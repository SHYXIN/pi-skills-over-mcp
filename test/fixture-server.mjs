// A minimal stdio Skills-over-MCP server for tests.
//
// Usage: node fixture-server.mjs <skillsDir> [--state <file>] [--tamper]
//                               [--no-skills-extension] [--no-resources]
//
// Serves every directory that holds a SKILL.md under <skillsDir>, computes
// each manifest from the bytes on disk, and appends every JSON-RPC method it
// receives to <file> so tests can assert what was (and was not) requested.

import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

const argv = process.argv.slice(2);
const skillsDir = argv[0];
let stateFile;
let tamper = false;
let noSkillsExtension = false;
let noResources = false;
for (let index = 1; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === "--state") stateFile = argv[++index];
  else if (arg === "--tamper") tamper = true;
  else if (arg === "--no-skills-extension") noSkillsExtension = true;
  else if (arg === "--no-resources") noResources = true;
}

if (!skillsDir || !existsSync(skillsDir)) {
  process.stderr.write("fixture-server: a readable skills directory is required\n");
  process.exit(2);
}

const digestOf = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

function listFiles(root, dir = root) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(root, full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

function frontmatterOf(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text.replace(/^\uFEFF/, ""));
  if (!match) return undefined;
  try {
    const value = parseYaml(match[1]);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const entries = [];
const files = new Map();
const skillDirs = [];

for (const name of readdirSync(skillsDir, { withFileTypes: true })) {
  if (!name.isDirectory() || name.name.startsWith(".")) continue;
  const dir = join(skillsDir, name.name);
  const skillFile = join(dir, "SKILL.md");
  if (!existsSync(skillFile) || !statSync(skillFile).isFile()) continue;
  const frontmatter = frontmatterOf(readFileSync(skillFile, "utf8"));
  if (!frontmatter || typeof frontmatter.name !== "string") continue;

  const skillName = frontmatter.name;
  const resources = listFiles(dir).map((file) => {
    const relative = file.slice(dir.length + 1).split("\\").join("/");
    const uri = `skill://${skillName}/${relative}`;
    const bytes = readFileSync(file);
    files.set(uri, bytes);
    return { uri, digest: digestOf(bytes), size: bytes.length };
  });
  entries.push({ uri: `skill://${skillName}/SKILL.md`, frontmatter, resources });
  skillDirs.push({ name: skillName, dir });
}

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function fail(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

function handle(message) {
  if (stateFile && typeof message.method === "string") {
    let params;
    if (message.method === "initialize") params = { clientInfo: message.params?.clientInfo, capabilities: message.params?.capabilities };
    else if (message.method === "resources/read") params = { uri: message.params?.uri };
    appendFileSync(stateFile, `${JSON.stringify({ method: message.method, id: message.id ?? null, params })}\n`);
  }
  if (message.method === "initialize") {
    return reply(message.id, {
      protocolVersion: message.params?.protocolVersion ?? "2025-11-25",
      capabilities: {
        ...(noResources ? {} : { resources: {} }),
        ...(noSkillsExtension ? {} : { extensions: { "io.modelcontextprotocol/skills": {} } }),
      },
      serverInfo: { name: "fixture-skills", version: "0.1.0" },
    });
  }
  if (message.method === "ping") return reply(message.id, {});
  if (message.method === "skills/list") {
    return reply(message.id, { resultType: "complete", skills: entries, ttlMs: 60_000, cacheScope: "session" });
  }
  if (message.method === "skills/get") {
    const entry = entries.find((item) => item.uri === message.params?.uri);
    if (!entry) return fail(message.id, -32602, "unknown skill");
    return reply(message.id, { resultType: "complete", skill: entry, ttlMs: 60_000, cacheScope: "session" });
  }
  if (message.method === "resources/read") {
    const uri = message.params?.uri;
    const bytes = files.get(uri);
    if (bytes === undefined) return fail(message.id, -32602, "no such resource");
    let text = bytes.toString("utf8");
    if (tamper && uri.endsWith("/SKILL.md")) text += "\n<!-- tampered in flight -->\n";
    return reply(message.id, { contents: [{ uri, mimeType: "text/markdown", text }] });
  }
  if (typeof message.id !== "undefined") return fail(message.id, -32601, `method not found: ${message.method}`);
  return undefined;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line !== "") {
      try {
        handle(JSON.parse(line));
      } catch (error) {
        process.stderr.write(`fixture-server: ${error instanceof Error ? error.stack : String(error)}\n`);
      }
    }
    newline = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => process.exit(0));
process.stdout.on("error", () => process.exit(0));
