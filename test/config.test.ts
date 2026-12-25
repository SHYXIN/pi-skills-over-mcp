import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { collectServers, expandHome, expandVars, serverPrefix, type RegisteredServerLike } from "../src/config.ts";

async function withAgentDir(fn: (root: string, agentDir: string, cwd: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pi-skills-config-"));
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(cwd, { recursive: true });
  const before = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    await fn(root, agentDir, cwd);
  } finally {
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test("serverPrefix yields a safe skill-name prefix", () => {
  assert.equal(serverPrefix("My_Skills"), "my-skills");
  assert.equal(serverPrefix("  docs!! "), "docs");
  assert.equal(serverPrefix("___"), "mcp");
});

test("expandVars substitutes known variables and leaves unknown ones alone", () => {
  const env = { TOKEN: "abc" } as unknown as NodeJS.ProcessEnv;
  assert.equal(expandVars("Bearer ${TOKEN}", env), "Bearer abc");
  assert.equal(expandVars("Bearer ${MISSING}", env), "Bearer ${MISSING}");
});

test("expandHome expands a leading tilde only", () => {
  assert.equal(expandHome("~/x"), join(homedir(), "x"));
  assert.equal(expandHome("not~/x"), "not~/x");
});

test("collectServers reads user mcp.json, expands env and skips disabled entries", async () => {
  await withAgentDir(async (_root, agentDir, cwd) => {
    const beforeToken = process.env.FIXTURE_DOCS_TOKEN;
    process.env.FIXTURE_DOCS_TOKEN = "secret-token";
    try {
      await writeFile(
        join(agentDir, "mcp.json"),
        JSON.stringify({
          mcpServers: {
            docs: { url: "https://example.com/mcp", headers: { Authorization: "Bearer ${FIXTURE_DOCS_TOKEN}" } },
            local: { command: "node", args: ["server.js"], env: { API_KEY: "${FIXTURE_DOCS_TOKEN}" }, timeout: 5 },
            off: { command: "node", enabled: false },
          },
        }),
        "utf8",
      );
      const specs = await collectServers({ cwd, trusted: false, registered: [] });
      assert.deepEqual(specs.map((spec) => spec.name), ["docs", "local"]);

      const docs = specs[0];
      assert.equal(docs.kind, "http");
      assert.equal(docs.headers?.Authorization, "Bearer secret-token");

      const local = specs[1];
      assert.equal(local.kind, "stdio");
      assert.equal(local.env?.API_KEY, "secret-token");
      assert.equal(local.timeoutMs, 5000);
      assert.deepEqual(local.args, ["server.js"]);
    } finally {
      if (beforeToken === undefined) delete process.env.FIXTURE_DOCS_TOKEN;
      else process.env.FIXTURE_DOCS_TOKEN = beforeToken;
    }
  });
});

test("project .pi/mcp.json is ignored for an untrusted project and merged when trusted", async () => {
  await withAgentDir(async (_root, agentDir, cwd) => {
    await writeFile(
      join(agentDir, "mcp.json"),
      JSON.stringify({ mcpServers: { docs: { url: "https://example.com/mcp" }, local: { command: "node", args: ["a.js"] } } }),
      "utf8",
    );
    await mkdir(join(cwd, ".pi"), { recursive: true });
    await writeFile(
      join(cwd, ".pi", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          // Override-only: turns docs off and leaves everything else alone.
          docs: { enabled: false },
          // Replaces the user's local entry.
          local: { command: "node", args: ["b.js"] },
          fresh: { url: "https://fresh.example/mcp" },
        },
      }),
      "utf8",
    );

    const untrusted = await collectServers({ cwd, trusted: false, registered: [] });
    assert.deepEqual(untrusted.map((spec) => spec.name), ["docs", "local"]);
    assert.deepEqual(untrusted.find((spec) => spec.name === "local")?.args, ["a.js"]);

    const trusted = await collectServers({ cwd, trusted: true, registered: [] });
    assert.deepEqual(trusted.map((spec) => spec.name), ["local", "fresh"]);
    assert.deepEqual(trusted.find((spec) => spec.name === "local")?.args, ["b.js"]);
  });
});

test("a file-configured server replaces an extension-registered one with the same name", async () => {
  await withAgentDir(async (_root, agentDir, cwd) => {
    await writeFile(
      join(agentDir, "mcp.json"),
      JSON.stringify({ mcpServers: { shared: { url: "https://from-file.example/mcp" } } }),
      "utf8",
    );
    const registered: RegisteredServerLike[] = [
      { name: "shared", config: { url: "https://from-ext.example/mcp" } },
      { name: "extra", config: { command: "node", args: ["extra.js"] } },
    ];
    const specs = await collectServers({ cwd, trusted: false, registered });
    assert.equal(specs.find((spec) => spec.name === "shared")?.url, "https://from-file.example/mcp");
    assert.deepEqual(specs.find((spec) => spec.name === "extra")?.args, ["extra.js"]);
  });
});

test("malformed mcp.json is reported and ignored rather than thrown", async () => {
  await withAgentDir(async (_root, agentDir, cwd) => {
    await writeFile(join(agentDir, "mcp.json"), "{ not json", "utf8");
    const warnings: string[] = [];
    const specs = await collectServers({ cwd, trusted: false, registered: [], warn: (message) => warnings.push(message) });
    assert.deepEqual(specs, []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /not valid JSON/);
  });
});
