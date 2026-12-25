import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { lintPrompts } from "./lint-prompts.ts";

function lintPrompt(name: string, instructions: string): string[] {
  const directory = mkdtempSync(join(tmpdir(), "lint-prompts-"));

  try {
    mkdirSync(join(directory, "prompts"));
    mkdirSync(join(directory, "skills", "recall"), { recursive: true });
    writeFileSync(join(directory, "skills", "recall", "SKILL.md"), "# Recall");
    writeFileSync(
      join(directory, "prompts", `${name}.md`),
      `---\ndescription: Adapted from skills/recall/SKILL.md\n---\n\n${instructions}\n`,
    );

    return lintPrompts(directory);
  } finally {
    rmSync(directory, { recursive: true });
  }
}

test("a prompt that uses a skill fails and the error names the fix", () => {
  for (const instructions of [
    "Use the recall skill and follow it. Find: $@",
    "Use the `recall` skill.",
    "Read the skill named `recall` and follow it.",
    "Follow skills/recall/SKILL.md.",
  ]) {
    const errors = lintPrompt("remember", instructions);
    assert.equal(errors.length, 1, instructions);
    assert.match(errors[0], /^prompts\/remember\.md: .*\/skill:recall/);
  }
});

test("a prompt with the same name as a skill fails", () => {
  assert.equal(lintPrompt("recall", "Search past sessions.").length, 1);
});

test("a prompt may suggest a skill command to the user", () => {
  assert.deepEqual(
    lintPrompt("correct", "Suggest `/skill:recall` in the reply."),
    [],
  );
});
