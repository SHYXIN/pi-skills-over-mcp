/**
 * One MCP connection that advertises the Skills extension.
 *
 * The connection is this extension's own: pi's built-in MCP support does not
 * send the extension capability in `initialize`, so skills cannot be read from
 * its connections. The server list still comes from pi's mcp.json.
 */

import { McpClient, StdioTransport, StreamableHttpTransport } from "@earendil-works/pi-mcp";
import type { ClientCapabilities, ServerCapabilities } from "@earendil-works/pi-mcp";
import type { ServerSpec } from "./config.ts";
import { SKILLS_EXTENSION } from "./skills.ts";
import { VERSION } from "./version.ts";

const MAX_LIST_PAGES = 100;

export class SkillsConnection {
  readonly spec: ServerSpec;
  private client: McpClient | undefined;
  serverCapabilities: ServerCapabilities | undefined;
  protocolVersion: string | undefined;

  constructor(spec: ServerSpec) {
    this.spec = spec;
  }

  get connected(): boolean {
    return this.client !== undefined && this.client.connectionState === "connected";
  }

  /** Open the connection; a closed one is opened again. */
  async ensureConnected(): Promise<void> {
    if (this.connected) return;
    if (this.client !== undefined) await this.client.close().catch(() => {});
    this.client = undefined;

    const capabilities: ClientCapabilities = { extensions: { [SKILLS_EXTENSION]: {} } };
    const client = new McpClient({
      name: "pi-skills-over-mcp",
      version: VERSION,
      capabilities,
      protocol: this.spec.protocol,
      requestTimeoutMs: this.spec.timeoutMs,
      connectTimeoutMs: Math.min(this.spec.timeoutMs, 15_000),
    });

    const transport =
      this.spec.kind === "stdio"
        ? new StdioTransport({
            command: this.spec.command ?? "",
            args: this.spec.args ?? [],
            ...(this.spec.cwd === undefined ? {} : { cwd: this.spec.cwd }),
            ...(this.spec.env === undefined ? {} : { env: this.spec.env }),
            inheritEnv: true,
            stderr: "pipe",
          })
        : new StreamableHttpTransport({
            url: this.spec.url ?? "",
            ...(this.spec.headers === undefined ? {} : { headers: this.spec.headers }),
          });

    try {
      await client.connect(transport);
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }

    this.client = client;
    this.serverCapabilities = client.serverCapabilities;
    this.protocolVersion = client.protocolVersion;
  }

  /** Whether the server declared both the resources capability and the Skills extension. */
  get skillCapability(): "yes" | "no-extension" | "no-resources" {
    const capabilities = this.serverCapabilities;
    const extensions = capabilities?.extensions;
    const declared = extensions !== undefined && extensions !== null && typeof extensions === "object" && SKILLS_EXTENSION in extensions;
    if (!declared) return "no-extension";
    if (capabilities?.resources === undefined) return "no-resources";
    return "yes";
  }

  /** Every entry from every page of `skills/list`; the raw values, not yet trusted. */
  async listSkills(signal?: AbortSignal): Promise<unknown[]> {
    const client = this.requireClient();
    const entries: unknown[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const result = await client.request<{ skills?: unknown; nextCursor?: unknown }>(
        "skills/list",
        cursor === undefined ? {} : { cursor },
        signal === undefined ? {} : { signal },
      );
      if (result === null || typeof result !== "object" || !Array.isArray(result.skills)) {
        throw new Error("skills/list returned no skills array");
      }
      entries.push(...result.skills);
      const next = result.nextCursor;
      if (typeof next !== "string" || next === "") break;
      cursor = next;
    }
    return entries;
  }

  /** One entry by URI; the stale-manifest refresh path. */
  async getSkill(uri: string, signal?: AbortSignal): Promise<unknown> {
    const client = this.requireClient();
    const result = await client.request<{ skill?: unknown }>(
      "skills/get",
      { uri },
      signal === undefined ? {} : { signal },
    );
    if (result === null || typeof result !== "object" || !("skill" in result)) {
      throw new Error(`skills/get returned no entry for ${uri}`);
    }
    return result.skill;
  }

  /** Fetch one file's raw bytes through `resources/read`. */
  async readResource(uri: string, signal?: AbortSignal): Promise<Uint8Array> {
    const client = this.requireClient();
    const result = await client.readResource(uri, signal === undefined ? {} : { signal });
    const contents = result?.contents;
    if (!Array.isArray(contents) || contents.length === 0) {
      throw new Error(`resources/read returned no content for ${uri}`);
    }
    const first = contents[0] as { text?: unknown; blob?: unknown };
    if (typeof first.text === "string") return new TextEncoder().encode(first.text);
    if (typeof first.blob === "string") return new Uint8Array(Buffer.from(first.blob, "base64"));
    throw new Error(`resources/read returned neither text nor base64 for ${uri}`);
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    if (client !== undefined) await client.close().catch(() => {});
  }

  private requireClient(): McpClient {
    if (this.client === undefined) throw new Error(`MCP server "${this.spec.name}" is not connected`);
    return this.client;
  }
}
