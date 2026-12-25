/**
 * pi-skills-over-mcp: MCP-served Agent Skills (SEP-2640) as native pi skills.
 *
 * Discovery reads pi's own mcp.json server list and pi.getMcpServers(), opens
 * this extension's own MCP connections (pi's built-in client does not advertise
 * the Skills extension), and writes frontmatter-only placeholders into a cache
 * directory contributed through `resources_discover`. The real SKILL.md and its
 * files are fetched and verified only when `/skill:<name>` or a read actually
 * touches them.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SkillsHost, type Policy } from "./src/host.ts";

/**
 * `pin` asks before a skill version loads; `review` loads and marks new or
 * changed versions; `trust` loads without asking. The environment variable
 * wins over the CLI flag.
 */
export function readPolicy(flag: boolean | string | undefined, env: NodeJS.ProcessEnv = process.env): Policy {
  const raw = (env.PI_MCP_SKILLS_POLICY ?? (typeof flag === "string" ? flag : "pin")).trim().toLowerCase();
  return raw === "trust" || raw === "review" ? raw : "pin";
}

/** Namespaced names (`<server>-<skill>`) are the default; `off` keeps the declared name. */
export function readNamespace(flag: boolean | string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.PI_MCP_SKILLS_NAMESPACE ?? (typeof flag === "string" ? flag : "on")).trim().toLowerCase();
  return !(raw === "off" || raw === "false" || raw === "0" || raw === "no");
}

export async function createSkillsExtension(pi: ExtensionAPI): Promise<SkillsHost> {
  pi.registerFlag("mcp-skills-policy", {
    type: "string",
    default: "pin",
    description:
      "How MCP skills are gated: pin asks before a version loads, review loads and marks new or changed skills, trust loads without asking. PI_MCP_SKILLS_POLICY wins.",
  });
  pi.registerFlag("mcp-skills-namespace", {
    type: "string",
    default: "on",
    description:
      "on prefixes every MCP skill name with its server (server-skill); off uses the declared name. PI_MCP_SKILLS_NAMESPACE wins.",
  });

  const host = new SkillsHost({
    getPolicy: () => readPolicy(pi.getFlag("mcp-skills-policy")),
    getNamespace: () => readNamespace(pi.getFlag("mcp-skills-namespace")),
  });

  pi.on("resources_discover", async (event, ctx) => {
    try {
      return await host.discover({
        cwd: event.cwd,
        trusted: ctx.isProjectTrusted(),
        registered: pi.getMcpServers(),
        ctx,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      host.diagnostics.push(`pi-skills-over-mcp: discovery failed: ${message}`);
      try {
        ctx.ui.notify(`pi-skills-over-mcp: discovery failed: ${message}`, "warning");
      } catch {
        // No UI: the diagnostic is still recorded.
      }
      return { skillPaths: [] };
    }
  });

  pi.on("session_start", (event) => {
    host.onSessionStart(event.reason);
  });

  pi.on("session_shutdown", async () => {
    await host.shutdown();
  });

  pi.on("input", async (event, ctx) => host.handleInput(event, ctx));

  pi.on("tool_call", async (event, ctx) => host.handleToolCall(event, ctx));

  return host;
}

export default createSkillsExtension;
export type { Policy } from "./src/host.ts";
