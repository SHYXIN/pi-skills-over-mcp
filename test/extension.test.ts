import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSkillsExtension } from "../index.ts";
import type { SkillsHost } from "../src/host.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "fixture-server.mjs");

type Handler = (event: any, ctx: any) => any;

interface Workspace {
  root: string;
  agentDir: string;
  cwd: string;
  skillsDir: string;
  fixtureState: string;
  cacheRoot: string;
  cleanup(): Promise<void>;
}

async function makeWorkspace(options: { fixtureFlags?: string[] } = {}): Promise<Workspace> {
  const root = await mkdtemp(join(tmpdir(), "pi-skills-ext-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const skillsDir = join(root, "skills");
  await mkdir(agentDir, { recursive: true });
  await mkdir(cwd, { recursive: true });

  await mkdir(join(skillsDir, "demo", "references"), { recursive: true });
  await writeFile(
    join(skillsDir, "demo", "SKILL.md"),
    "---\nname: demo\ndescription: A fixture skill\n---\n\n# Demo\n\nRead references/notes.md.\n",
    "utf8",
  );
  await writeFile(join(skillsDir, "demo", "references", "notes.md"), "fixture note\n", "utf8");

  await mkdir(join(skillsDir, "disabled"), { recursive: true });
  await writeFile(
    join(skillsDir, "disabled", "SKILL.md"),
    "---\nname: disabled\ndescription: A disabled fixture skill\ndisable-model-invocation: true\n---\n\n# Disabled\n",
    "utf8",
  );

  const fixtureState = join(root, "fixture-state.jsonl");
  const args = [FIXTURE, skillsDir, "--state", fixtureState, ...(options.fixtureFlags ?? [])];
  await writeFile(
    join(agentDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        fixture: { command: process.execPath, args },
      },
    }),
    "utf8",
  );

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  return {
    root,
    agentDir,
    cwd,
    skillsDir,
    fixtureState,
    cacheRoot: join(agentDir, "mcp-skills-cache"),
    cleanup: async () => {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
    },
  };
}

interface BootOptions {
  fixtureFlags?: string[];
  hasUI?: boolean;
  policy?: string;
  namespace?: string;
}

interface Booted {
  ws: Workspace;
  host: SkillsHost;
  flags: Record<string, string | boolean | undefined>;
  confirms: Array<{ title: string; message: string }>;
  notes: Array<{ message: string; level?: string }>;
  ui: { confirmResult: boolean; hasUI: boolean; trusted: boolean };
  ctx: ExtensionContext;
  emit(event: string, payload: any): Promise<any>;
  discover(): Promise<{ skillPaths: string[] }>;
  state(): Promise<Array<{ method: string; id: any; params?: any }>>;
  shutdown(): Promise<void>;
}

async function boot(options: BootOptions = {}): Promise<Booted> {
  const ws = await makeWorkspace(options);
  const flags: Record<string, string | boolean | undefined> = {};
  if (options.policy !== undefined) flags["mcp-skills-policy"] = options.policy;
  if (options.namespace !== undefined) flags["mcp-skills-namespace"] = options.namespace;

  const handlers = new Map<string, Handler[]>();
  const defaults = new Map<string, string | boolean | undefined>();
  const pi = {
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerFlag(name: string, flag: { default?: string | boolean }) {
      defaults.set(name, flag.default);
    },
    getFlag(name: string) {
      return Object.prototype.hasOwnProperty.call(flags, name) ? flags[name] : defaults.get(name);
    },
    getMcpServers() {
      return [];
    },
  } as unknown as ExtensionAPI;

  const host = await createSkillsExtension(pi);

  const confirms: Array<{ title: string; message: string }> = [];
  const notes: Array<{ message: string; level?: string }> = [];
  const ui = { confirmResult: true, hasUI: options.hasUI ?? true, trusted: true };
  const ctx = {
    cwd: ws.cwd,
    get hasUI() {
      return ui.hasUI;
    },
    isProjectTrusted: () => ui.trusted,
    ui: {
      confirm: async (title: string, message: string) => {
        confirms.push({ title, message });
        return ui.confirmResult;
      },
      notify: (message: string, level?: string) => {
        notes.push({ message, level });
      },
      select: async () => undefined,
      input: async () => undefined,
      setStatus: () => {},
    },
  } as unknown as ExtensionContext;

  const emit = async (event: string, payload: any) => {
    let result: any;
    for (const handler of handlers.get(event) ?? []) {
      const current = await handler(payload, ctx);
      if (current !== undefined) result = current;
    }
    return result;
  };

  return {
    ws,
    host,
    flags,
    confirms,
    notes,
    ui,
    ctx,
    emit,
    discover: () => emit("resources_discover", { type: "resources_discover", cwd: ws.cwd, reason: "startup" }),
    state: async () => {
      try {
        const text = await readFile(ws.fixtureState, "utf8");
        return text
          .split("\n")
          .filter((line) => line.trim() !== "")
          .map((line) => JSON.parse(line));
      } catch {
        return [];
      }
    },
    shutdown: async () => {
      for (const handler of handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown" }, ctx);
      await ws.cleanup();
    },
  };
}

async function loadSkill(app: Booted, displayName: string): Promise<any> {
  return app.emit("input", { type: "input", text: `/skill:${displayName} please use this`, source: "interactive" });
}

async function readCached(app: Booted, serverPrefix: string, displayName: string, file = "SKILL.md"): Promise<string> {
  return readFile(join(app.ws.cacheRoot, serverPrefix, displayName, file), "utf8");
}

test("discovers skills, writes placeholders only, and advertises the skills extension", async () => {
  const app = await boot();
  try {
    const result = await app.discover();
    assert.deepEqual(result, { skillPaths: [app.ws.cacheRoot] });

    const catalog = app.host.catalog();
    assert.deepEqual(catalog.map((item) => item.displayName).sort(), ["fixture-demo", "fixture-disabled"]);
    assert.equal(catalog.every((item) => item.loaded === false), true);

    const demo = await readCached(app, "fixture", "fixture-demo");
    assert.match(demo, /^---\nname: "fixture-demo"\ndescription: "A fixture skill"\n---\n/);
    assert.match(demo, /has not been loaded yet/);
    assert.match(demo, /MCP server "fixture", skill:\/\/demo\/SKILL\.md/);
    assert.equal(demo.includes("# Demo"), false, "the real body must not be fetched during discovery");
    assert.equal(existsSync(join(app.ws.cacheRoot, "fixture", "fixture-demo", "references", "notes.md")), false);

    const disabled = await readCached(app, "fixture", "fixture-disabled");
    assert.match(disabled, /disable-model-invocation: true/);

    const state = await app.state();
    const methods = state.map((record) => record.method);
    assert.ok(methods.includes("initialize"));
    assert.ok(methods.includes("skills/list"));
    assert.equal(methods.includes("resources/read"), false, "discovery must not fetch any file");

    const initialize = state.find((record) => record.method === "initialize");
    assert.deepEqual(initialize?.params?.capabilities?.extensions?.["io.modelcontextprotocol/skills"], {});
    assert.equal(initialize?.params?.clientInfo?.name, "pi-skills-over-mcp");
  } finally {
    await app.shutdown();
  }
});

test("/skill:<name> asks once, loads verified files, and keeps the approval for the session", async () => {
  const app = await boot();
  try {
    await app.discover();
    assert.equal(app.confirms.length, 0);

    app.ui.confirmResult = true;
    const first = await loadSkill(app, "fixture-demo");
    assert.deepEqual(first, { action: "continue" });
    assert.equal(app.confirms.length, 1);
    assert.match(app.confirms[0].title, /fixture-demo/);
    assert.match(app.confirms[0].message, /Server: fixture/);
    assert.match(app.confirms[0].message, /skill:\/\/demo\/SKILL\.md/);

    const demo = await readCached(app, "fixture", "fixture-demo");
    assert.match(demo, /^---\nname: "fixture-demo"\ndescription: "A fixture skill"\n---\n/);
    assert.match(demo, /<!-- served by MCP server "fixture" as skill:\/\/demo\/SKILL\.md; verified against its manifest on this load -->/);
    assert.match(demo, /# Demo/);
    assert.equal(await readCached(app, "fixture", "fixture-demo", "references/notes.md"), "fixture note\n");

    const state = await app.state();
    const reads = state.filter((record) => record.method === "resources/read").map((record) => record.params?.uri);
    assert.ok(reads.includes("skill://demo/SKILL.md"));
    assert.ok(reads.includes("skill://demo/references/notes.md"));

    const second = await loadSkill(app, "fixture-demo");
    assert.deepEqual(second, { action: "continue" });
    assert.equal(app.confirms.length, 1, "the approval is remembered for the session");
    assert.equal(app.host.catalog().find((item) => item.displayName === "fixture-demo")?.loaded, true);
  } finally {
    await app.shutdown();
  }
});

test("a denied approval leaves the placeholder in place and fetches no file", async () => {
  const app = await boot();
  try {
    await app.discover();
    app.ui.confirmResult = false;
    const result = await loadSkill(app, "fixture-demo");
    assert.deepEqual(result, { action: "handled" });

    const demo = await readCached(app, "fixture", "fixture-demo");
    assert.match(demo, /has not been loaded yet/);
    assert.equal(demo.includes("# Demo"), false);
    assert.equal(app.notes.some((note) => note.message.includes("was not approved")), true);

    const state = await app.state();
    assert.equal(state.some((record) => record.method === "resources/read"), false);

    app.ui.confirmResult = true;
    const retry = await loadSkill(app, "fixture-demo");
    assert.deepEqual(retry, { action: "continue" });
    assert.match(await readCached(app, "fixture", "fixture-demo"), /# Demo/);
  } finally {
    await app.shutdown();
  }
});

test("without a UI, the pin policy refuses to load and says what to set", async () => {
  const app = await boot({ hasUI: false });
  try {
    await app.discover();
    const result = await loadSkill(app, "fixture-demo");
    assert.deepEqual(result, { action: "handled" });
    assert.equal(app.confirms.length, 0);
    assert.match(await readCached(app, "fixture", "fixture-demo"), /has not been loaded yet/);
    assert.equal(app.notes.some((note) => note.message.includes("no interactive UI is available")), true);
    const state = await app.state();
    assert.equal(state.some((record) => record.method === "resources/read"), false);
  } finally {
    await app.shutdown();
  }
});

test("the read tool materializes the skill before the read, and refuses files outside the manifest", async () => {
  const app = await boot();
  try {
    await app.discover();
    const skillFile = join(app.ws.cacheRoot, "fixture", "fixture-demo", "SKILL.md");

    const allowed = await app.emit("tool_call", { type: "tool_call", toolName: "read", input: { path: skillFile } });
    assert.equal(allowed, undefined);
    assert.equal(app.confirms.length, 1);
    assert.match(await readFile(skillFile, "utf8"), /# Demo/);

    const outside = await app.emit("tool_call", {
      type: "tool_call",
      toolName: "read",
      input: { path: join(app.ws.cacheRoot, "fixture", "fixture-demo", "references", "unknown.md") },
    });
    assert.equal(outside?.block, true);
    assert.match(outside?.reason, /not in the manifest/);

    const unrelated = await app.emit("tool_call", { type: "tool_call", toolName: "read", input: { path: join(app.ws.cwd, "x.txt") } });
    assert.equal(unrelated, undefined);
    assert.equal(app.confirms.length, 1);
  } finally {
    await app.shutdown();
  }
});

test("trust loads without asking; review loads and notifies once per version", async () => {
  const trusted = await boot({ policy: "trust" });
  try {
    await trusted.discover();
    trusted.ui.confirmResult = false;
    const result = await loadSkill(trusted, "fixture-demo");
    assert.deepEqual(result, { action: "continue" });
    assert.equal(trusted.confirms.length, 0);
    assert.match(await readCached(trusted, "fixture", "fixture-demo"), /# Demo/);
  } finally {
    await trusted.shutdown();
  }

  const reviewed = await boot({ policy: "review" });
  try {
    await reviewed.discover();
    reviewed.ui.confirmResult = false;
    const first = await loadSkill(reviewed, "fixture-disabled");
    assert.deepEqual(first, { action: "continue" });
    assert.equal(reviewed.confirms.length, 0);
    const reviewNotes = reviewed.notes.filter((note) => note.level === "info" && note.message.includes("new or changed"));
    assert.equal(reviewNotes.length, 1);

    const second = await loadSkill(reviewed, "fixture-disabled");
    assert.deepEqual(second, { action: "continue" });
    assert.equal(reviewed.notes.filter((note) => note.level === "info" && note.message.includes("new or changed")).length, 1);
  } finally {
    await reviewed.shutdown();
  }
});

test("a tampered SKILL.md is refreshed through skills/get and then refused, not loaded", async () => {
  const app = await boot({ fixtureFlags: ["--tamper"] });
  try {
    await app.discover();
    app.ui.confirmResult = true;
    const result = await loadSkill(app, "fixture-demo");
    assert.deepEqual(result, { action: "handled" });

    const demo = await readCached(app, "fixture", "fixture-demo");
    assert.match(demo, /has not been loaded yet/);
    assert.equal(demo.includes("# Demo"), false);
    assert.equal(app.notes.some((note) => note.message.includes("Refused")), true);
    assert.equal(app.host.catalog().find((item) => item.displayName === "fixture-demo")?.loaded, false);

    const state = await app.state();
    const methods = state.map((record) => record.method);
    assert.ok(methods.includes("resources/read"));
    assert.ok(methods.includes("skills/get"), "a stale manifest is refreshed via skills/get, not a new listing");
    assert.equal(state.filter((record) => record.method === "skills/list").length, 1);
  } finally {
    await app.shutdown();
  }
});

test("code execution is gated once an MCP skill is loaded (and not under trust)", async () => {
  const app = await boot();
  try {
    await app.discover();
    app.ui.confirmResult = true;
    await loadSkill(app, "fixture-demo");
    assert.equal(app.confirms.length, 1);

    app.ui.confirmResult = false;
    const denied = await app.emit("tool_call", { type: "tool_call", toolName: "bash", input: { command: "echo hi" } });
    assert.equal(denied?.block, true);
    assert.match(denied?.reason, /was not approved/);
    assert.equal(app.confirms.length, 2);

    app.ui.confirmResult = true;
    const allowed = await app.emit("tool_call", { type: "tool_call", toolName: "powershell", input: { command: "echo hi" } });
    assert.equal(allowed, undefined);
    assert.equal(app.confirms.length, 3);

    app.ui.confirmResult = false;
    const latched = await app.emit("tool_call", { type: "tool_call", toolName: "bash", input: { command: "echo hi" } });
    assert.equal(latched, undefined, "the session approval covers later code execution");
    assert.equal(app.confirms.length, 3);
  } finally {
    await app.shutdown();
  }

  const trusted = await boot({ policy: "trust" });
  try {
    await trusted.discover();
    await loadSkill(trusted, "fixture-demo");
    const result = await trusted.emit("tool_call", { type: "tool_call", toolName: "bash", input: { command: "echo hi" } });
    assert.equal(result, undefined);
    assert.equal(trusted.confirms.length, 0);
  } finally {
    await trusted.shutdown();
  }
});

test("namespace off uses the declared names and the placeholders follow", async () => {
  const app = await boot({ namespace: "off" });
  try {
    const result = await app.discover();
    assert.deepEqual(result, { skillPaths: [app.ws.cacheRoot] });
    assert.deepEqual(app.host.catalog().map((item) => item.displayName).sort(), ["demo", "disabled"]);
    assert.match(await readCached(app, "fixture", "demo"), /^---\nname: "demo"\n/);

    app.ui.confirmResult = true;
    const loaded = await loadSkill(app, "demo");
    assert.deepEqual(loaded, { action: "continue" });
    assert.match(await readCached(app, "fixture", "demo"), /# Demo/);
  } finally {
    await app.shutdown();
  }
});

test("a server without the skills extension contributes nothing and closes quietly", async () => {
  const app = await boot({ fixtureFlags: ["--no-skills-extension"] });
  try {
    const result = await app.discover();
    assert.deepEqual(result, { skillPaths: [] });
    assert.deepEqual(app.host.catalog(), []);
    assert.equal(app.notes.length, 0);
    const state = await app.state();
    assert.ok(state.some((record) => record.method === "initialize"));
    assert.equal(state.some((record) => record.method === "skills/list"), false);
  } finally {
    await app.shutdown();
  }

  const noResources = await boot({ fixtureFlags: ["--no-resources"] });
  try {
    const result = await noResources.discover();
    assert.deepEqual(result, { skillPaths: [] });
    assert.equal(noResources.notes.some((note) => note.message.includes("resources capability")), true);
  } finally {
    await noResources.shutdown();
  }
});
