import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import hygiene from "./index.ts";
import type { LintResult } from "./lint.ts";

const SWALLOWED_ERROR = "try {\n  run();\n} catch {}\n";

const DENSE_LINE =
  "export const point = { left: 1, right: 2, top: 3, bottom: 4 };\n";

interface LintParams {
  directory?: string;
  base?: string;
}

interface LintTool {
  execute(
    toolCallId: string,
    params: LintParams & { clef: boolean },
    signal: undefined,
    onUpdate: undefined,
    ctx: { cwd: string },
  ): Promise<{ content: { text: string }[]; details: LintResult }>;
}

function registeredTool(): LintTool {
  let tool: LintTool | undefined;

  // SAFETY: registering the extension and running its tool with Clef off only use these members.
  hygiene({
    events: { emit() {}, on() {} },
    registerTool(definition: LintTool) {
      tool = definition;
    },
    registerCommand() {},
  } as unknown as ExtensionAPI);

  assert.ok(tool);

  return tool;
}

async function lintIn(cwd: string, params: LintParams = {}) {
  const { content, details } = await registeredTool().execute(
    "call",
    { clef: false, ...params },
    undefined,
    undefined,
    { cwd },
  );

  return { text: content[0].text, details };
}

function runGit(root: string, ...args: string[]): void {
  execFileSync("git", [
    "-C",
    root,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "commit.gpgsign=false",
    ...args,
  ]);
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    const fullPath = join(root, path);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  }
}

function commitAll(root: string): void {
  runGit(root, "add", "-A");
  runGit(root, "commit", "-q", "-m", "commit");
}

function createRepo(context: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "hygiene-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  runGit(root, "init", "-q", "-b", "main");
  writeFiles(root, { "README.md": "demo\n" });
  commitAll(root);

  return root;
}

test("a long report keeps the most severe diagnostics and counts the rest", async (context) => {
  const root = createRepo(context);
  writeFiles(root, {
    "a.ts": DENSE_LINE.repeat(2_000),
    "z.ts": SWALLOWED_ERROR,
  });

  const { text, details } = await lintIn(root);

  assert.ok(text.length < 42_000, `report has ${text.length} characters`);
  assert.match(text, /^z\.ts:\d+\S* \w+ code-restraint\/swallowed-error/m);
  assert.match(text, /\d+ of \d+ diagnostics are not shown \(/);
  assert.match(text, /^Checked 2 files/m);
  assert.ok(JSON.stringify(details.diagnostics).length < 100_000);
});

test("a short report is not cut", async (context) => {
  const root = createRepo(context);
  writeFiles(root, { "a.ts": DENSE_LINE });

  const { text } = await lintIn(root);

  assert.match(text, /^a\.ts:1\S* info code-restraint\/dense-line/m);
  assert.doesNotMatch(text, /not shown/);
});

test("a large untracked directory is skipped and named", async (context) => {
  const root = createRepo(context);

  const downloads = Object.fromEntries(
    Array.from({ length: 201 }, (_, index) => [
      `downloads/chunks/${index}.js`,
      SWALLOWED_ERROR,
    ]),
  );

  writeFiles(root, { ...downloads, "src/new.ts": SWALLOWED_ERROR });

  const { text } = await lintIn(root);

  assert.match(text, /^src\/new\.ts/m);
  assert.doesNotMatch(text, /^downloads\/chunks/m);
  assert.match(text, /downloads\/ is untracked and has 201 files/);
});

test("minified files are skipped and named", async (context) => {
  const root = createRepo(context);
  writeFiles(root, { "bundle.js": "try{run()}catch{};".repeat(400) });

  const { text } = await lintIn(root);

  assert.match(text, /1 minified files were skipped, such as bundle\.js/);
  assert.match(text, /^Checked 0 files/m);
});

test("directory lints another worktree", async (context) => {
  const session = createRepo(context);
  const other = createRepo(context);
  writeFiles(session, { "session.ts": SWALLOWED_ERROR });
  writeFiles(other, { "other.ts": SWALLOWED_ERROR });

  const { text } = await lintIn(session, { directory: other });

  assert.match(text, /^other\.ts/m);
  assert.doesNotMatch(text, /session\.ts/);
});

test("base ignores commits the branch does not have yet", async (context) => {
  const root = createRepo(context);
  writeFiles(root, { "old.ts": SWALLOWED_ERROR });
  commitAll(root);
  runGit(root, "checkout", "-q", "-b", "feature");
  writeFiles(root, { "feature.ts": SWALLOWED_ERROR });
  commitAll(root);
  runGit(root, "checkout", "-q", "main");
  runGit(root, "rm", "-q", "old.ts");
  runGit(root, "commit", "-q", "-m", "remove old.ts");
  runGit(root, "checkout", "-q", "feature");

  const { text } = await lintIn(root, { base: "main" });

  assert.match(text, /^feature\.ts/m);
  assert.doesNotMatch(text, /^old\.ts/m);
});
