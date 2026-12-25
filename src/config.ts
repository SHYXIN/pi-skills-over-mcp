/**
 * Where the server list comes from and what one server entry means.
 *
 * The list is pi's own: `~/.pi/agent/mcp.json` for the user, the trusted
 * project's `.pi/mcp.json`, and servers other extensions registered with
 * `pi.registerMcpServer()`. One place to configure a server, and the built-in
 * MCP support and this extension both read it.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ServerSpec {
  /** The host-assigned label: the entry's name in mcp.json. */
  name: string;
  kind: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  timeoutMs: number;
  protocol: "auto" | "2026-07-28";
}

export interface RegisteredServerLike {
  name: string;
  config: unknown;
}

export interface CollectOptions {
  cwd: string;
  trusted: boolean;
  registered: readonly RegisteredServerLike[];
  warn?: (message: string) => void;
}

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(2));
  return path;
}

/** `~/` and `${NAME}` expansion, matching how pi reads the same files. */
export function expandVars(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, name: string) => env[name] ?? match);
}

/** pi's agent config directory: `--agent-dir` / `PI_CODING_AGENT_DIR`, else `~/.pi/agent`. */
export function getAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PI_CODING_AGENT_DIR;
  if (configured !== undefined && configured.trim() !== "") return expandHome(configured.trim());
  return join(homedir(), ".pi", "agent");
}

export function cacheRootFor(agentDir: string): string {
  return join(agentDir, "mcp-skills-cache");
}

/** A server name as a skill-name prefix: lowercase letters, digits, single hyphens. */
export function serverPrefix(name: string): string {
  const prefix = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return prefix === "" ? "mcp" : prefix;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringMap(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      out[key] = expandVars(expandHome(String(value)));
    }
  }
  return out;
}

async function readServersFile(path: string, warn: (message: string) => void): Promise<Record<string, unknown> | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    warn(`${path} is not valid JSON (${error instanceof Error ? error.message : String(error)})`);
    return undefined;
  }
  if (!isRecord(parsed) || !isRecord(parsed.mcpServers)) return undefined;
  return parsed.mcpServers;
}

function buildSpec(name: string, raw: unknown, warn: (message: string) => void): ServerSpec | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.enabled === false) return undefined;

  if (raw.oauth !== undefined || raw.auth !== undefined) {
    warn(`MCP server "${name}" uses OAuth/auth, which pi-skills-over-mcp does not implement; use headers or env instead`);
  }

  const timeoutSeconds = typeof raw.timeout === "number" && Number.isFinite(raw.timeout) && raw.timeout > 0 ? raw.timeout : 60;
  const protocol = raw.protocol === "2026-07-28" ? "2026-07-28" : "auto";
  const command = typeof raw.command === "string" && raw.command.trim() !== "" ? expandHome(expandVars(raw.command.trim())) : undefined;
  const url = typeof raw.url === "string" && /^https?:\/\//i.test(raw.url.trim()) ? expandVars(raw.url.trim()) : undefined;
  const args = Array.isArray(raw.args) ? raw.args.map((arg) => expandHome(expandVars(String(arg)))) : [];

  if (command !== undefined) {
    return {
      name,
      kind: "stdio",
      command,
      args,
      env: stringMap(raw.env),
      ...(typeof raw.cwd === "string" && raw.cwd !== "" ? { cwd: expandHome(expandVars(raw.cwd)) } : {}),
      timeoutMs: timeoutSeconds * 1000,
      protocol,
    };
  }
  if (url !== undefined) {
    return {
      name,
      kind: "http",
      url,
      headers: stringMap(raw.headers),
      timeoutMs: timeoutSeconds * 1000,
      protocol,
    };
  }
  warn(`MCP server "${name}" has neither a command nor an http(s) url`);
  return undefined;
}

/** Merge the three sources in precedence order and turn them into specs. */
export async function collectServers(options: CollectOptions): Promise<ServerSpec[]> {
  const warn = options.warn ?? (() => {});
  const merged = new Map<string, Record<string, unknown>>();

  for (const server of options.registered) {
    if (isRecord(server.config)) merged.set(server.name, server.config);
  }

  const userServers = await readServersFile(join(getAgentDir(), "mcp.json"), warn);
  if (userServers !== undefined) {
    for (const [name, raw] of Object.entries(userServers)) {
      if (isRecord(raw)) merged.set(name, raw);
    }
  }

  if (options.trusted) {
    const projectServers = await readServersFile(join(options.cwd, ".pi", "mcp.json"), warn);
    if (projectServers !== undefined) {
      for (const [name, raw] of Object.entries(projectServers)) {
        if (!isRecord(raw)) continue;
        const existing = merged.get(name);
        const overrideOnly = raw.command === undefined && raw.url === undefined && raw.type === undefined;
        merged.set(name, overrideOnly && existing !== undefined ? { ...existing, ...raw } : raw);
      }
    }
  }

  const specs: ServerSpec[] = [];
  for (const [name, raw] of merged) {
    const spec = buildSpec(name, raw, warn);
    if (spec !== undefined) specs.push(spec);
  }
  return specs;
}
