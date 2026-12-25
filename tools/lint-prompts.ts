// Fails when a workflow has both a prompt and a skill.
// Usage: node --experimental-strip-types tools/lint-prompts.ts [package directory]
import { globSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

function usesSkill(prompt: string, skill: string): boolean {
  const mention = new RegExp(
    [
      `\\b${skill}\`? skill\\b`,
      `\\bskill (named |called )?\`?${skill}\\b`,
      `\\bskills/${skill}/`,
    ].join("|"),
    "i",
  );

  return mention.test(prompt);
}

export function lintPrompts(directory: string): string[] {
  const skills = globSync("skills/*/SKILL.md", { cwd: directory })
    .map((path) => basename(dirname(path)))
    .sort();

  const errors: string[] = [];

  for (const path of globSync("prompts/*.md", { cwd: directory }).sort()) {
    const source = readFileSync(join(directory, path), "utf8");
    const instructions = source.replace(/^---\n[\s\S]*?\n---\n/, "");

    for (const skill of skills) {
      const sameName = basename(path, ".md") === skill;

      if (!sameName && !usesSkill(instructions, skill)) {
        continue;
      }

      errors.push(
        `${path}: duplicates skills/${skill}/SKILL.md. Keep one: if the skill needs other files, such as scripts, delete ${path} and run it with /skill:${skill}; otherwise move its instructions into ${path} and delete skills/${skill}/.`,
      );
    }
  }

  return errors;
}

if (import.meta.main) {
  const [, , directory = "."] = process.argv;
  const errors = lintPrompts(directory);

  for (const error of errors) {
    console.error(error);
  }

  process.exitCode = errors.length > 0 ? 1 : 0;
}
