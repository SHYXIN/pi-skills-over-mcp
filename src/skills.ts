/**
 * The Agent Skills shape the Skills extension (SEP-2640) rides on, plus the
 * checks a host has to make before it trusts a listing entry or a file's bytes.
 *
 * The bytes stay on the server and are the truth. Everything here is about
 * proving that a byte string is the byte string the manifest promised before
 * any of it reaches the model.
 */

import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";

/** The extension identifier servers declare, and clients advertise. */
export const SKILLS_EXTENSION = "io.modelcontextprotocol/skills";

/** Limits the extension fixes for every conforming host. */
export const MAX_SKILL_FILES = 512;
export const MAX_SKILL_BYTES = 16 * 1024 * 1024;

const SKILL_NAME = /^[\p{Ll}\p{N}]+(?:-[\p{Ll}\p{N}]+)*$/u;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

export interface SkillResource {
  uri: string;
  digest: string;
  size: number;
}

export interface SkillEntry {
  uri: string;
  frontmatter: Record<string, unknown>;
  resources: SkillResource[];
}

export interface ParsedSkillFile {
  frontmatter: Record<string, unknown>;
  body: string;
}

export interface Failure {
  ok: false;
  reason: string;
}

export function failure(reason: string): Failure {
  return { ok: false, reason };
}

export function sha256Digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** Parse a SKILL.md's YAML frontmatter and the body after it. */
export function parseSkillFile(bytes: Uint8Array): ParsedSkillFile | undefined {
  const text = new TextDecoder("utf-8").decode(bytes).replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (match === null) return undefined;
  let frontmatter: unknown;
  try {
    frontmatter = parseYaml(match[1]);
  } catch {
    return undefined;
  }
  if (frontmatter === null || typeof frontmatter !== "object" || Array.isArray(frontmatter)) return undefined;
  return { frontmatter: frontmatter as Record<string, unknown>, body: text.slice(match[0].length) };
}

/** Field-by-field comparison, including nested objects and arrays. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const left = a as Record<string, unknown>;
    const right = b as Record<string, unknown>;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && deepEqual(left[key], right[key]));
  }
  return false;
}

/** Agent Skills names: 1-64 lowercase letters or digits with single hyphens. */
export function validateSkillName(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return "a skill name must be 1-64 characters";
  if (!SKILL_NAME.test(value)) return `skill name ${JSON.stringify(value)} is not lowercase letters, digits and single hyphens`;
  return undefined;
}

export function skillRootOf(uri: string): string {
  return uri.endsWith("/SKILL.md") ? uri.slice(0, -"/SKILL.md".length) : uri;
}

/** Path of a file inside its skill directory, with `/` separators. */
export function relativePathInSkill(uri: string, root: string): string {
  return uri.slice(root.length + 1);
}

/** One fingerprint for the whole file set; approvals and staleness bind to it. */
export function revisionOf(entry: SkillEntry): string {
  const resources = [...entry.resources]
    .sort((left, right) => (left.uri < right.uri ? -1 : left.uri > right.uri ? 1 : 0))
    .map((resource) => `${resource.uri}\u0000${resource.digest}\u0000${resource.size}`);
  return `${entry.uri}\n${resources.join("\n")}`;
}

/** Check a listing entry against the extension's shape before trusting it. */
export function validateEntry(raw: unknown): { ok: true; entry: SkillEntry } | Failure {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return failure("entry is not an object");
  const value = raw as Record<string, unknown>;

  if (typeof value.uri !== "string") return failure("entry has no uri");
  const uri = value.uri;
  const parsed = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.+)\/SKILL\.md$/.exec(uri);
  if (parsed === null) return failure(`skill uri ${JSON.stringify(uri)} is not <scheme>://<skill-path>/SKILL.md`);

  if (value.frontmatter === null || typeof value.frontmatter !== "object" || Array.isArray(value.frontmatter)) {
    return failure("entry has no frontmatter object");
  }
  const frontmatter = value.frontmatter as Record<string, unknown>;
  const nameError = validateSkillName(frontmatter.name);
  if (nameError !== undefined) return failure(nameError);
  const name = frontmatter.name as string;
  if (typeof frontmatter.description !== "string" || frontmatter.description.trim() === "") return failure("skill has no description");
  if (frontmatter.description.length > 1024) return failure("description exceeds 1024 characters");

  const segments = parsed[2].split("/");
  if (segments[segments.length - 1] !== name) {
    return failure(`skill path ends with "${segments[segments.length - 1]}", not its declared name "${name}"`);
  }

  if (value.resources === "dynamic") return failure("generated (dynamic) skills are not supported");
  if (!Array.isArray(value.resources)) return failure("resources is missing");
  if (value.resources.length === 0) return failure("resources is empty");
  if (value.resources.length > MAX_SKILL_FILES) {
    return failure(`resources has ${value.resources.length} files, over the limit of ${MAX_SKILL_FILES}`);
  }

  const skillRoot = `${parsed[1]}://${parsed[2]}`;
  const seen = new Set<string>();
  const resources: SkillResource[] = [];
  let total = 0;
  let skillMd = 0;

  for (const item of value.resources) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return failure("a resource is not an object");
    const resource = item as Record<string, unknown>;
    if (typeof resource.uri !== "string") return failure("a resource has no uri");
    if (!resource.uri.startsWith(`${skillRoot}/`)) {
      return failure(`resource ${resource.uri} is outside the skill directory ${skillRoot}`);
    }
    const path = resource.uri.slice(skillRoot.length + 1);
    if (path === "" || path.includes("\\") || path.startsWith("/")) {
      return failure(`resource path ${JSON.stringify(path)} is not a relative path`);
    }
    if (path.split("/").some((part) => part === "" || part === "." || part === "..")) {
      return failure(`resource path ${JSON.stringify(path)} leaves the skill directory`);
    }
    if (seen.has(resource.uri)) return failure(`resource ${resource.uri} is listed twice`);
    seen.add(resource.uri);
    if (typeof resource.digest !== "string" || !DIGEST.test(resource.digest)) {
      return failure(`resource ${path} has no sha256 digest`);
    }
    if (typeof resource.size !== "number" || !Number.isInteger(resource.size) || resource.size < 0) {
      return failure(`resource ${path} has an invalid size`);
    }
    total += resource.size;
    if (path === "SKILL.md") skillMd += 1;
    resources.push({ uri: resource.uri, digest: resource.digest, size: resource.size });
  }

  if (skillMd !== 1) return failure("resources must list SKILL.md exactly once");
  if (total > MAX_SKILL_BYTES) return failure(`skill files total ${total} bytes, over the limit of ${MAX_SKILL_BYTES}`);

  return { ok: true, entry: { uri, frontmatter, resources } };
}

/** Size first (cheap), then the SHA-256 over raw bytes. */
export function verifyResourceBytes(resource: SkillResource, bytes: Uint8Array): { ok: true } | Failure {
  if (bytes.byteLength !== resource.size) {
    return failure(`${resource.uri} is ${bytes.byteLength} bytes, not the ${resource.size} its entry carries`);
  }
  if (sha256Digest(bytes) !== resource.digest) {
    return failure(`${resource.uri} does not hash to the digest its entry carries`);
  }
  return { ok: true };
}

/** Verify SKILL.md's bytes and that its frontmatter agrees with the entry. */
export function verifySkillBytes(entry: SkillEntry, bytes: Uint8Array): { ok: true; file: ParsedSkillFile } | Failure {
  const skillMd = entry.resources.find((resource) => resource.uri === entry.uri);
  if (skillMd === undefined) return failure("entry has no SKILL.md resource");
  const bytesCheck = verifyResourceBytes(skillMd, bytes);
  if (!bytesCheck.ok) return bytesCheck;
  const file = parseSkillFile(bytes);
  if (file === undefined) return failure("SKILL.md has no valid YAML frontmatter");
  if (!deepEqual(file.frontmatter, entry.frontmatter)) {
    return failure("SKILL.md frontmatter does not match the manifest entry");
  }
  return { ok: true, file };
}
