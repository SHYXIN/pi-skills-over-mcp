/**
 * The host side: discover skills, publish placeholders pi can scan, and turn
 * a placeholder into verified bytes only when the skill is actually loaded.
 *
 * Loading happens at two points, because pi has two ways into a skill:
 *   - `/skill:<name>` arrives as direct input and is expanded by pi right
 *     after the input event, so the input hook materializes the file first;
 *   - the model reads `<location>/SKILL.md` from the system prompt, so the
 *     tool_call hook materializes every file of that skill before the read.
 * Nothing is fetched at discovery: the placeholder is built from the listing
 * entry's frontmatter and the manifest's file names, digests and sizes.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  cacheRootFor,
  collectServers,
  expandHome,
  getAgentDir,
  serverPrefix,
  type RegisteredServerLike,
  type ServerSpec,
} from "./config.ts";
import { SkillsConnection } from "./mcp.ts";
import {
  relativePathInSkill,
  revisionOf,
  sha256Digest,
  skillRootOf,
  validateEntry,
  verifyResourceBytes,
  verifySkillBytes,
  type ParsedSkillFile,
  type SkillEntry,
  type SkillResource,
} from "./skills.ts";

export type Policy = "pin" | "review" | "trust";

/** Built-in pi tools that execute code on this machine. */
const CODE_EXECUTION_TOOLS = new Set(["bash", "powershell", "shell", "exec"]);

export interface HostContext {
  cwd: string;
  hasUI: boolean;
  isProjectTrusted(): boolean;
  ui: {
    confirm(title: string, message: string): Promise<boolean>;
    notify(message: string, type?: "info" | "warning" | "error"): void;
  };
}

export interface InputLike {
  text: string;
  source?: string;
}

export interface ToolCallLike {
  toolName: string;
  input?: unknown;
}

export type InputDecision = { action: "continue" } | { action: "handled" } | undefined;
export type ToolDecision = { block: true; reason: string } | undefined;

interface SkillRecord {
  server: string;
  serverPrefix: string;
  /** The name the server declares in SKILL.md frontmatter. */
  name: string;
  /** The name in pi's catalog and `/skill:<name>`. */
  displayName: string;
  uri: string;
  entry: SkillEntry;
  revision: string;
  dir: string;
  skillFilePath: string;
  placeholder: boolean;
  loadedRevision?: string;
}

interface ServerState {
  spec: ServerSpec;
  prefix: string;
  connection: SkillsConnection;
  entries: SkillEntry[];
  error?: string;
}

export interface DiscoverOptions {
  cwd: string;
  trusted: boolean;
  registered: readonly RegisteredServerLike[];
  ctx: HostContext;
}

export interface HostOptions {
  getPolicy: () => Policy;
  getNamespace: () => boolean;
  agentDir?: () => string;
}

export interface SkillInfo {
  displayName: string;
  name: string;
  server: string;
  uri: string;
  description: string;
  dir: string;
  loaded: boolean;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fitName(name: string): string {
  let value = name;
  if (value.length > 64) value = value.slice(0, 64).replace(/-+$/g, "");
  return value === "" ? "mcp-skill" : value;
}

function relativeInside(dir: string, file: string): string | undefined {
  const rel = relative(dir, file);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return rel.split(sep).join("/");
}

function resolveInside(dir: string, relativePath: string): string | undefined {
  const target = resolve(dir, relativePath);
  return relativeInside(dir, target) === undefined ? undefined : target;
}

function frontmatterFor(displayName: string, entry: SkillEntry): string {
  const lines = [
    "---",
    `name: ${JSON.stringify(displayName)}`,
    `description: ${JSON.stringify(String(entry.frontmatter.description))}`,
  ];
  if (entry.frontmatter["disable-model-invocation"] === true) lines.push("disable-model-invocation: true");
  lines.push("---");
  return lines.join("\n");
}

function placeholderContent(record: SkillRecord): string {
  const origin = `<!-- pi-skills-over-mcp: MCP server "${record.server}", ${record.uri}; placeholder, not loaded yet -->`;
  return (
    `${frontmatterFor(record.displayName, record.entry)}\n\n${origin}\n\n` +
    `This MCP skill has not been loaded yet. Send \`/skill:${record.displayName}\` or read ` +
    `${JSON.stringify(record.skillFilePath)} to load and verify it from server "${record.server}".\n`
  );
}

function renderSkillMd(displayName: string, server: string, uri: string, entry: SkillEntry, body: string): string {
  const origin = `<!-- served by MCP server "${server}" as ${uri}; verified against its manifest on this load -->`;
  return `${frontmatterFor(displayName, entry)}\n\n${origin}\n\n${body.replace(/^\r?\n+/, "")}`;
}

async function fileMatches(path: string, digest: string, size: number): Promise<boolean> {
  try {
    const bytes = await readFile(path);
    return bytes.byteLength === size && sha256Digest(bytes) === digest;
  } catch {
    return false;
  }
}

export class SkillsHost {
  readonly diagnostics: string[] = [];
  private readonly options: HostOptions;
  private readonly servers = new Map<string, ServerState>();
  private readonly skills = new Map<string, SkillRecord>();
  /** Fingerprints (server, uri, revision) approved or marked reviewed this session. */
  private readonly approvals = new Set<string>();
  private readonly reviewed = new Set<string>();
  /** Skills whose verified body was loaded this session: displayName -> revision. */
  private readonly active = new Map<string, string>();
  private execApproved = false;

  constructor(options: HostOptions) {
    this.options = options;
  }

  /** What discovery found: for a command, a status line, and tests. */
  catalog(): SkillInfo[] {
    return [...this.skills.values()].map((record) => ({
      displayName: record.displayName,
      name: record.name,
      server: record.server,
      uri: record.uri,
      description: String(record.entry.frontmatter.description),
      dir: record.dir,
      loaded: !record.placeholder,
    }));
  }

  private agentDirPath(): string {
    return this.options.agentDir === undefined ? getAgentDir() : this.options.agentDir();
  }

  private cacheRootPath(): string {
    return cacheRootFor(this.agentDirPath());
  }

  private diagnostic(message: string): void {
    this.diagnostics.push(message);
  }

  private report(ctx: HostContext, message: string, type: "info" | "warning" | "error" = "warning"): void {
    this.diagnostics.push(message);
    try {
      ctx.ui.notify(message, type);
    } catch {
      // A context without a working notify still leaves the diagnostic behind.
    }
  }

  /**
   * Read pi's server list, list skills from every server that declares the
   * extension, then write placeholders only. No file bytes are fetched here.
   */
  async discover(options: DiscoverOptions): Promise<{ skillPaths: string[] }> {
    const { cwd, trusted, registered, ctx } = options;
    await this.closeServers();
    this.servers.clear();
    this.skills.clear();
    this.active.clear();
    this.execApproved = false;
    this.diagnostics.length = 0;

    const specs = await collectServers({
      cwd,
      trusted,
      registered,
      warn: (message) => this.diagnostic(message),
    });

    const usedPrefixes = new Set<string>();
    for (const spec of specs) {
      let prefix = serverPrefix(spec.name);
      if (usedPrefixes.has(prefix)) {
        let n = 2;
        while (usedPrefixes.has(`${prefix}-${n}`)) n += 1;
        this.diagnostic(`MCP server "${spec.name}" publishes under prefix "${prefix}-${n}" because "${prefix}" is taken`);
        prefix = `${prefix}-${n}`;
      }
      usedPrefixes.add(prefix);
      this.servers.set(spec.name, { spec, prefix, connection: new SkillsConnection(spec), entries: [] });
    }

    await Promise.all([...this.servers.values()].map((state) => this.discoverOne(state, ctx)));

    const cacheRoot = this.cacheRootPath();
    const namespace = this.options.getNamespace();
    const usedNames = new Set<string>();
    const records: SkillRecord[] = [];

    for (const state of this.servers.values()) {
      for (const entry of state.entries) {
        const name = String(entry.frontmatter.name);
        const base = fitName(namespace ? `${state.prefix}-${name}` : name);
        let displayName = base;
        if (usedNames.has(displayName)) {
          if (!namespace) {
            this.diagnostic(`MCP server "${state.spec.name}": skill "${name}" skipped because the name "${displayName}" is already taken`);
            continue;
          }
          let n = 2;
          while (usedNames.has(fitName(`${base}-${n}`))) n += 1;
          displayName = fitName(`${base}-${n}`);
          this.diagnostic(`MCP server "${state.spec.name}": skill "${name}" published as "${displayName}" because "${base}" is taken`);
        }
        usedNames.add(displayName);
        const dir = join(cacheRoot, state.prefix, displayName);
        records.push({
          server: state.spec.name,
          serverPrefix: state.prefix,
          name,
          displayName,
          uri: entry.uri,
          entry,
          revision: revisionOf(entry),
          dir,
          skillFilePath: join(dir, "SKILL.md"),
          placeholder: true,
        });
      }
    }

    try {
      await rm(cacheRoot, { recursive: true, force: true });
    } catch (error) {
      this.diagnostic(`Could not clear the skill cache at ${cacheRoot}: ${describe(error)}`);
    }
    await mkdir(cacheRoot, { recursive: true });
    for (const record of records) {
      await mkdir(record.dir, { recursive: true });
      await writeFile(record.skillFilePath, placeholderContent(record), "utf8");
      this.skills.set(record.displayName, record);
    }

    // Keep only the connections that published at least one skill.
    for (const state of this.servers.values()) {
      const hasSkills = records.some((record) => record.server === state.spec.name);
      if (!hasSkills) await state.connection.close();
    }

    return { skillPaths: records.length > 0 ? [cacheRoot] : [] };
  }

  private async discoverOne(state: ServerState, ctx: HostContext): Promise<void> {
    try {
      await state.connection.ensureConnected();
    } catch (error) {
      state.error = `MCP server "${state.spec.name}" did not connect: ${describe(error)}`;
      this.report(ctx, state.error, "warning");
      return;
    }

    const capability = state.connection.skillCapability;
    if (capability === "no-extension") {
      // Configured for tools only: not an error, and no skills to publish.
      await state.connection.close();
      return;
    }
    if (capability === "no-resources") {
      state.error = `MCP server "${state.spec.name}" declares the skills extension but not the resources capability`;
      this.report(ctx, state.error, "warning");
      await state.connection.close();
      return;
    }

    let rawEntries: unknown[];
    try {
      rawEntries = await state.connection.listSkills();
    } catch (error) {
      state.error = `MCP server "${state.spec.name}": skills/list failed: ${describe(error)}`;
      this.report(ctx, state.error, "warning");
      await state.connection.close();
      return;
    }

    for (const raw of rawEntries) {
      const checked = validateEntry(raw);
      if (checked.ok) {
        state.entries.push(checked.entry);
      } else {
        this.diagnostic(`MCP server "${state.spec.name}": rejected a skill entry: ${checked.reason}`);
      }
    }
  }

  private fingerprint(record: SkillRecord, revision: string): string {
    return `${record.server}\u0000${record.uri}\u0000${revision}`;
  }

  private async ensureApproved(record: SkillRecord, revision: string, ctx: HostContext): Promise<{ ok: true } | { ok: false; reason: string }> {
    const fingerprint = this.fingerprint(record, revision);
    if (this.approvals.has(fingerprint)) return { ok: true };

    const policy = this.options.getPolicy();
    if (policy === "pin") {
      if (!ctx.hasUI) {
        return {
          ok: false,
          reason:
            `MCP skill "${record.displayName}" from server "${record.server}" needs approval, but no interactive UI is available ` +
            "(set PI_MCP_SKILLS_POLICY=review or trust to load without asking)",
        };
      }
      const approved = await ctx.ui.confirm(
        `Load MCP skill "${record.displayName}"?`,
        `Server: ${record.server}\n` +
          `Skill: ${record.name} (published as "${record.displayName}")\n` +
          `URI: ${record.uri}\n` +
          `Description: ${String(record.entry.frontmatter.description)}\n\n` +
          "This skill comes from an MCP server, not from this machine. Load it and write its verified files to the skill cache?",
      );
      if (!approved) {
        return { ok: false, reason: `Loading MCP skill "${record.displayName}" from server "${record.server}" was not approved` };
      }
    } else if (policy === "review" && !this.reviewed.has(fingerprint)) {
      this.reviewed.add(fingerprint);
      this.report(ctx, `MCP skill "${record.displayName}" from server "${record.server}" is new or changed (policy: review)`, "info");
    }

    this.approvals.add(fingerprint);
    return { ok: true };
  }

  /**
   * Fetch SKILL.md, verify it against the entry, refresh through skills/get
   * when the entry is stale, then write every file of the manifest. Approval
   * is required before any file bytes are fetched.
   */
  async load(record: SkillRecord, ctx: Partial<HostContext> = {}): Promise<{ ok: true; record: SkillRecord } | { ok: false; reason: string }> {
    const state = this.servers.get(record.server);
    if (state === undefined) return { ok: false, reason: `MCP server "${record.server}" is no longer discovered` };
    const connection = state.connection;
    const hostCtx = ctx as HostContext;

    try {
      await connection.ensureConnected();
    } catch (error) {
      return { ok: false, reason: `MCP server "${record.server}" is not reachable: ${describe(error)}` };
    }

    let entry = record.entry;
    let revision = record.revision;
    let verified: { bytes: Uint8Array; file: ParsedSkillFile } | undefined;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const approved = await this.ensureApproved(record, revision, hostCtx);
      if (!approved.ok) return approved;

      let bytes: Uint8Array;
      try {
        bytes = await connection.readResource(entry.uri);
      } catch (error) {
        return { ok: false, reason: `Could not read ${entry.uri} from server "${record.server}": ${describe(error)}` };
      }

      const check = verifySkillBytes(entry, bytes);
      if (check.ok) {
        verified = { bytes, file: check.file };
        break;
      }
      if (attempt === 1) {
        return { ok: false, reason: `Refused ${entry.uri} from server "${record.server}": ${check.reason}` };
      }

      // The catalog we hold is stale. Refresh this one skill, not the listing.
      try {
        const raw = await connection.getSkill(entry.uri);
        const fresh = validateEntry(raw);
        if (!fresh.ok) {
          return { ok: false, reason: `Refused ${entry.uri} from server "${record.server}": refreshed entry is invalid (${fresh.reason})` };
        }
        const freshRevision = revisionOf(fresh.entry);
        if (freshRevision === revision) {
          return { ok: false, reason: `Refused ${entry.uri} from server "${record.server}": ${check.reason}` };
        }
        entry = fresh.entry;
        revision = freshRevision;
        record.entry = entry;
        record.revision = revision;
        this.diagnostic(`MCP server "${record.server}": ${record.name} changed; refreshed via skills/get and asking for approval again`);
      } catch (error) {
        return { ok: false, reason: `Refused ${entry.uri} from server "${record.server}": ${check.reason}; skills/get failed: ${describe(error)}` };
      }
    }
    if (verified === undefined) return { ok: false, reason: `Could not verify ${entry.uri} from server "${record.server}"` };

    const root = skillRootOf(entry.uri);
    await mkdir(record.dir, { recursive: true });
    await writeFile(record.skillFilePath, renderSkillMd(record.displayName, record.server, record.uri, entry, verified.file.body), "utf8");

    for (const resource of entry.resources) {
      if (resource.uri === entry.uri) continue;
      const rel = relativePathInSkill(resource.uri, root);
      const target = resolveInside(record.dir, rel);
      if (target === undefined) {
        this.report(hostCtx, `Skipped ${rel} of MCP skill "${record.displayName}": it leaves the skill directory`, "warning");
        continue;
      }
      if (await fileMatches(target, resource.digest, resource.size)) continue;
      try {
        const bytes = await connection.readResource(resource.uri);
        const check = verifyResourceBytes(resource, bytes);
        if (!check.ok) {
          this.report(hostCtx, `Refused ${rel} of MCP skill "${record.displayName}": ${check.reason}`, "warning");
          continue;
        }
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes);
      } catch (error) {
        this.report(hostCtx, `Could not write ${rel} of MCP skill "${record.displayName}": ${describe(error)}`, "warning");
      }
    }

    record.placeholder = false;
    record.loadedRevision = revision;
    this.active.set(record.displayName, revision);
    return { ok: true, record };
  }

  /** User typed `/skill:<name>`: materialize before pi expands the command. */
  async handleInput(event: InputLike, ctx: HostContext): Promise<InputDecision> {
    const match = /^\s*\/skill:(\S+)/.exec(event.text ?? "");
    if (match === null) return undefined;
    const record = this.skills.get(match[1]);
    if (record === undefined) return undefined;

    const result = await this.load(record, ctx);
    if (result.ok) return { action: "continue" };
    this.report(ctx, `pi-skills-over-mcp: ${result.reason}`, "warning");
    return { action: "handled" };
  }

  /** Gate reads of cached files and code execution while an MCP skill is loaded. */
  async handleToolCall(event: ToolCallLike, ctx: HostContext): Promise<ToolDecision> {
    if (event.toolName === "read") {
      const input = (event.input ?? {}) as Record<string, unknown>;
      if (typeof input.path !== "string") return undefined;
      const target = resolveReadPath(input.path, ctx.cwd);
      const hit = this.recordForPath(target);
      if (hit === undefined) return undefined;

      const { record, relative: rel } = hit;
      const root = skillRootOf(record.entry.uri);
      const listed = record.entry.resources.some(
        (resource) => resource.uri !== record.entry.uri && relativePathInSkill(resource.uri, root) === rel,
      );
      if (rel !== "SKILL.md" && !listed) {
        return {
          block: true,
          reason: `Refused to read ${rel}: it is not in the manifest of MCP skill "${record.displayName}" from server "${record.server}"`,
        };
      }

      const result = await this.load(record, ctx);
      if (!result.ok) return { block: true, reason: `pi-skills-over-mcp: ${result.reason}` };
      if (!existsSync(target)) {
        return {
          block: true,
          reason: `MCP skill "${record.displayName}": ${rel} could not be verified and written from server "${record.server}"`,
        };
      }
      return undefined;
    }

    if (CODE_EXECUTION_TOOLS.has(event.toolName) && this.active.size > 0) {
      if (this.options.getPolicy() === "trust" || this.execApproved) return undefined;
      const loaded = [...this.active.keys()].join(", ");
      if (!ctx.hasUI) {
        return {
          block: true,
          reason: `Code execution (${event.toolName}) requires approval while MCP skill(s) are loaded (${loaded}), and no interactive UI is available`,
        };
      }
      const allowed = await ctx.ui.confirm(
        `Run ${event.toolName} while an MCP skill is loaded`,
        `${loaded} (from an MCP server) is loaded. MCP skills cannot grant code execution. Allow ${event.toolName} for the rest of this session?`,
      );
      if (!allowed) {
        return { block: true, reason: `Code execution (${event.toolName}) was not approved while an MCP skill is loaded` };
      }
      this.execApproved = true;
      return undefined;
    }

    return undefined;
  }

  private recordForPath(target: string): { record: SkillRecord; relative: string } | undefined {
    let best: { record: SkillRecord; relative: string } | undefined;
    for (const record of this.skills.values()) {
      const rel = relativeInside(record.dir, target);
      if (rel === undefined) continue;
      if (best === undefined || record.dir.length > best.record.dir.length) best = { record, relative: rel };
    }
    return best;
  }

  /** A new session forgets approvals and the code-execution latch; a reload keeps them. */
  onSessionStart(reason: string): void {
    if (reason === "reload") return;
    this.approvals.clear();
    this.reviewed.clear();
    this.active.clear();
    this.execApproved = false;
  }

  async shutdown(): Promise<void> {
    await this.closeServers();
    this.skills.clear();
    this.active.clear();
  }

  private async closeServers(): Promise<void> {
    await Promise.allSettled([...this.servers.values()].map((state) => state.connection.close()));
    this.servers.clear();
  }
}

function resolveReadPath(path: string, cwd: string): string {
  return resolve(cwd, expandHome(path));
}
