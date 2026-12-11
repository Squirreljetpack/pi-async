import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerSkillDiscovery, SKILLS_DIR, skillPathsFor } from "../src/context/resources.ts";

/**
 * The skill directory is a host contract: `resources_discover` advertises a path, and the loader
 * needs frontmatter with a name and a description. The prose itself is not asserted here.
 */

const SKILL_FILE = join(SKILLS_DIR, "async-tasks", "SKILL.md");

function frontmatter(text: string): Record<string, string> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  assert.ok(match, "SKILL.md must start with YAML frontmatter");
  const fields: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const pair = /^([a-z-]+):\s*(.*)$/.exec(line);
    if (pair) fields[pair[1]!] = pair[2]!.trim();
  }
  return fields;
}

test("the shipped skill carries loadable frontmatter", () => {
  const fields = frontmatter(readFileSync(SKILL_FILE, "utf8"));
  assert.match(fields.name ?? "", /^[a-z0-9]+(?:-[a-z0-9]+)*$/, "skill names are lowercase-hyphenated");
  assert.ok((fields.description ?? "").length > 0, "the description is what the host shows the model");
});

test("skillPathsFor advertises the shipped directory and degrades when it is missing", () => {
  assert.deepEqual(skillPathsFor(), { skillPaths: [SKILLS_DIR] });
  const empty = mkdtempSync(join(tmpdir(), "pi-async-skill-empty-"));
  try {
    assert.equal(skillPathsFor(empty), undefined, "a stripped package must not advertise a missing skill");
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test("registerSkillDiscovery answers resources_discover and tolerates a degraded host", () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const pi = { on: (event: string, handler: (...args: unknown[]) => unknown) => { handlers.set(event, handler); return () => handlers.delete(event); } };
  registerSkillDiscovery(pi as never);
  const handler = handlers.get("resources_discover");
  assert.ok(handler, "the extension must answer resources_discover");
  assert.deepEqual(handler!(), { skillPaths: [SKILLS_DIR] });

  assert.doesNotThrow(() => registerSkillDiscovery({} as never), "a host without on() gets no skill, not a crash");
});
