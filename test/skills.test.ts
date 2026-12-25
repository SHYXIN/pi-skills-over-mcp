import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_SKILL_BYTES,
  deepEqual,
  parseSkillFile,
  revisionOf,
  sha256Digest,
  validateEntry,
  verifyResourceBytes,
  verifySkillBytes,
  type SkillEntry,
  type SkillResource,
} from "../src/skills.ts";

const SKILL_MD = "---\nname: demo\ndescription: A demo skill\n---\n\n# Demo\n\nBody.\n";

function entryFor(text: string, frontmatter: Record<string, unknown> = { name: "demo", description: "A demo skill" }): SkillEntry {
  const bytes = new TextEncoder().encode(text);
  const notes = new TextEncoder().encode("notes\n");
  return {
    uri: "skill://demo/SKILL.md",
    frontmatter,
    resources: [
      { uri: "skill://demo/SKILL.md", digest: sha256Digest(bytes), size: bytes.length },
      { uri: "skill://demo/references/notes.md", digest: sha256Digest(notes), size: notes.length },
    ],
  };
}

function rawEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = entryFor(SKILL_MD);
  return { ...base, ...overrides };
}

test("sha256Digest hashes raw bytes in the extension's format", () => {
  assert.equal(sha256Digest(new TextEncoder().encode("hello")), "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
});

test("parseSkillFile reads YAML frontmatter and leaves the body", () => {
  const parsed = parseSkillFile(new TextEncoder().encode(SKILL_MD));
  assert.deepEqual(parsed?.frontmatter, { name: "demo", description: "A demo skill" });
  assert.equal(parsed?.body.trim(), "# Demo\n\nBody.");
});

test("parseSkillFile handles CRLF and rejects missing or broken frontmatter", () => {
  const crlf = parseSkillFile(new TextEncoder().encode("---\r\nname: demo\r\ndescription: d\r\n---\r\n\r\nBody\r\n"));
  assert.equal(crlf?.frontmatter.name, "demo");
  assert.equal(parseSkillFile(new TextEncoder().encode("# no frontmatter\n")), undefined);
  assert.equal(parseSkillFile(new TextEncoder().encode("---\nname: [unclosed\n---\nbody\n")), undefined);
});

test("deepEqual compares nested shapes field by field", () => {
  assert.equal(deepEqual({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1 }), true);
  assert.equal(deepEqual({ a: 1, b: { c: [1, 2] } }, { a: 1, b: { c: [1, 3] } }), false);
  assert.equal(deepEqual({ a: 1 }, { a: 1, b: 2 }), false);
  assert.equal(deepEqual({ a: "1" }, { a: 1 }), false);
});

test("validateEntry accepts an entry that follows the extension's shape", () => {
  const checked = validateEntry(rawEntry());
  assert.equal(checked.ok, true);
  if (checked.ok) {
    assert.equal(checked.entry.uri, "skill://demo/SKILL.md");
    assert.equal(checked.entry.resources.length, 2);
    assert.equal(checked.entry.frontmatter.name, "demo");
  }
});

test("validateEntry rejects entries a host must not trust", () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["dynamic resources", rawEntry({ resources: "dynamic" })],
    ["missing resources", rawEntry({ resources: undefined })],
    ["a resource outside the skill directory", rawEntry({
      resources: [
        { uri: "skill://demo/SKILL.md", digest: sha256Digest(new TextEncoder().encode(SKILL_MD)), size: 10 },
        { uri: "skill://demo/../other/SKILL.md", digest: sha256Digest(new TextEncoder().encode("x")), size: 1 },
      ],
    })],
    ["a resource from another skill", rawEntry({
      resources: [
        { uri: "skill://demo/SKILL.md", digest: sha256Digest(new TextEncoder().encode(SKILL_MD)), size: 10 },
        { uri: "skill://other/notes.md", digest: sha256Digest(new TextEncoder().encode("x")), size: 1 },
      ],
    })],
    ["a bad digest", rawEntry({
      resources: [
        { uri: "skill://demo/SKILL.md", digest: "sha256:xyz", size: 10 },
      ],
    })],
    ["a negative size", rawEntry({
      resources: [
        { uri: "skill://demo/SKILL.md", digest: sha256Digest(new TextEncoder().encode(SKILL_MD)), size: -1 },
      ],
    })],
    ["SKILL.md listed twice", rawEntry({
      resources: [
        { uri: "skill://demo/SKILL.md", digest: sha256Digest(new TextEncoder().encode(SKILL_MD)), size: 10 },
        { uri: "skill://demo/SKILL.md", digest: sha256Digest(new TextEncoder().encode(SKILL_MD)), size: 10 },
      ],
    })],
    ["no SKILL.md in the manifest", rawEntry({
      resources: [{ uri: "skill://demo/notes.md", digest: sha256Digest(new TextEncoder().encode("x")), size: 1 }],
    })],
    ["a path that does not end in the declared name", rawEntry({ uri: "skill://wrong/SKILL.md" })],
    ["a name that is not kebab-case", rawEntry({ frontmatter: { name: "Demo_Skill", description: "d" } })],
    ["an empty description", rawEntry({ frontmatter: { name: "demo", description: "  " } })],
    ["a description over 1024 characters", rawEntry({ frontmatter: { name: "demo", description: "x".repeat(1025) } })],
  ];
  for (const [label, raw] of cases) {
    const checked = validateEntry(raw);
    assert.equal(checked.ok, false, label);
    if (!checked.ok) assert.ok(checked.reason.length > 0, label);
  }
});

test("validateEntry enforces the extension's file count and size limits", () => {
  const tooMany = Array.from({ length: 513 }, (_, index) => ({
    uri: `skill://demo/files/${index}.txt`,
    digest: sha256Digest(new TextEncoder().encode("x")),
    size: 1,
  }));
  const count = validateEntry(rawEntry({ resources: tooMany }));
  assert.equal(count.ok, false);
  if (!count.ok) assert.match(count.reason, /over the limit of 512/);

  const huge = validateEntry(rawEntry({
    resources: [
      { uri: "skill://demo/SKILL.md", digest: sha256Digest(new TextEncoder().encode(SKILL_MD)), size: MAX_SKILL_BYTES },
      { uri: "skill://demo/big.bin", digest: sha256Digest(new TextEncoder().encode("x")), size: 1 },
    ],
  }));
  assert.equal(huge.ok, false);
  if (!huge.ok) assert.match(huge.reason, /over the limit/);
});

test("verifySkillBytes checks size, digest and frontmatter field by field", () => {
  const bytes = new TextEncoder().encode(SKILL_MD);
  const entry = entryFor(SKILL_MD);

  const good = verifySkillBytes(entry, bytes);
  assert.equal(good.ok, true);

  const short = verifySkillBytes(entry, bytes.slice(0, bytes.length - 1));
  assert.equal(short.ok, false);
  if (!short.ok) assert.match(short.reason, /bytes, not the/);

  const tampered = new TextEncoder().encode(SKILL_MD.replace("Body.", "Bodx."));
  const changed = verifySkillBytes(entry, tampered);
  assert.equal(changed.ok, false);
  if (!changed.ok) assert.match(changed.reason, /does not hash/);

  // Same bytes, but the entry's frontmatter claims a different description.
  const mismatch = verifySkillBytes(entryFor(SKILL_MD, { name: "demo", description: "Another" }), bytes);
  assert.equal(mismatch.ok, false);
  if (!mismatch.ok) assert.match(mismatch.reason, /frontmatter does not match/);

  // A nested field difference is a mismatch too.
  const nested = verifySkillBytes(
    entryFor(SKILL_MD, { name: "demo", description: "A demo skill", metadata: { tier: "pro" } }),
    bytes,
  );
  assert.equal(nested.ok, false);
});

test("verifyResourceBytes reports size before hashing", () => {
  const resource: SkillResource = {
    uri: "skill://demo/notes.md",
    digest: sha256Digest(new TextEncoder().encode("notes\n")),
    size: 6,
  };
  assert.equal(verifyResourceBytes(resource, new TextEncoder().encode("notes\n")).ok, true);
  const wrongSize = verifyResourceBytes(resource, new TextEncoder().encode("notes"));
  assert.equal(wrongSize.ok, false);
  if (!wrongSize.ok) assert.match(wrongSize.reason, /not the 6/);
  const wrongDigest = verifyResourceBytes({ ...resource, digest: `sha256:${"0".repeat(64)}` }, new TextEncoder().encode("notes\n"));
  assert.equal(wrongDigest.ok, false);
  if (!wrongDigest.ok) assert.match(wrongDigest.reason, /hash/);
});

test("revisionOf changes when any file, digest or size changes", () => {
  const entry = entryFor(SKILL_MD);
  const same = entryFor(SKILL_MD);
  assert.equal(revisionOf(entry), revisionOf(same));

  const other = { ...entry, resources: entry.resources.map((resource, index) => (index === 1 ? { ...resource, digest: `sha256:${"a".repeat(64)}` } : resource)) };
  assert.notEqual(revisionOf(entry), revisionOf(other));
});
