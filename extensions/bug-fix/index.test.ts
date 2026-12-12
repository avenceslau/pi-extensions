import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import bugFix from "./index.ts";

type Tool = {
  execute: (
    ...args: unknown[]
  ) => Promise<{ details: { branch: string; windowId: string } }>;
};

const directory = mkdtempSync(join(tmpdir(), "bug-fix-"));
const callLog = join(directory, "calls.jsonl");
const sessionsFile = join(directory, "sessions.json");

// Each fake records its argv and prints what the extension expects from the real program.
const FAKE_PROGRAMS = {
  git: `
case "$1 $2" in
  "rev-parse --show-toplevel") echo "${directory}" ;;
  "rev-parse --git-common-dir") echo .git ;;
  "rev-parse origin/HEAD^{commit}") echo abc123 ;;
esac`,
  shirei: `echo "${directory}"`,
  rex: `
case "$1 $2" in
  "ls --json") cat "${sessionsFile}" ;;
  new\\ *) echo '{"session_id":"session:new","initial_windows":[{"window_id":"window:first"}]}' ;;
  "window new") echo '{"window_id":"window:added"}' ;;
esac`,
};

for (const [name, body] of Object.entries(FAKE_PROGRAMS)) {
  const path = join(directory, name);
  writeFileSync(
    path,
    `#!/bin/sh\nnode -e 'process.stdout.write(JSON.stringify(process.argv.slice(1))+"\\n")' ${name} "$@" >> "${callLog}"\n${body}\n`,
  );
  chmodSync(path, 0o755);
}

process.env.PATH = `${directory}:${process.env.PATH}`;
process.env.PI_CODING_AGENT_DIR = join(directory, "agent");

function calls(program: string): string[][] {
  // SAFETY: every line is the JSON array of strings a fake program wrote.
  return readFileSync(callLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[])
    .filter(([name]) => name === program)
    .map(([, ...args]) => args);
}

function setup(existingSessions: { session_id: string; label: string }[]) {
  writeFileSync(callLog, "");
  writeFileSync(sessionsFile, JSON.stringify({ sessions: existingSessions }));

  let tool: Tool | undefined;

  // SAFETY: start_bug_fix uses only these members of the extension API.
  const pi = {
    registerTool: (definition: Tool) => {
      tool = definition;
    },
    getThinkingLevel: () => "high",
    events: { emit: () => undefined },
  } as unknown as ExtensionAPI;

  bugFix(pi);

  if (!tool) {
    throw new Error("start_bug_fix was not registered");
  }

  const registeredTool = tool;

  const context = {
    cwd: directory,
    model: { provider: "provider", id: "model" },
    sessionManager: { getSessionFile: () => "/sessions/reporter.jsonl" },
    ui: { notify: () => undefined },
  };

  return (params: Record<string, string>) =>
    registeredTool.execute("call", params, undefined, undefined, context);
}

test("creates the bugs session and a worktree for the first bug", async () => {
  const startBugFix = setup([{ session_id: "session:main", label: "main" }]);

  const started = await startBugFix({
    title: "Parser drops   trailing newline",
    description: "parse() in src/parse.ts loses the final line.",
  });

  const { branch, ...window } = started.details;
  assert.match(branch, /^bug\/parser-drops-trailing-newline-[0-9a-f]{6}$/);
  assert.deepEqual(window, {
    sessionId: "session:new",
    windowId: "window:first",
    createdSession: true,
    worktree: directory,
  });

  assert.deepEqual(calls("shirei"), [
    [
      "branch",
      branch,
      "--base",
      "abc123",
      "--no-open",
      "--print-path",
      "--install=none",
    ],
  ]);

  const create = calls("rex")[1];
  const separator = create.indexOf("--");
  assert.deepEqual(create.slice(0, separator), [
    "new",
    "bugs",
    "--window",
    "Parser drops trailing newline",
    "--cwd",
    directory,
    "--json",
  ]);

  const command = create.slice(separator + 1);
  assert.deepEqual(command.slice(0, 7), [
    "pi",
    "--name",
    "Bug: Parser drops trailing newline",
    "--model",
    "provider/model",
    "--thinking",
    "high",
  ]);
  assert.equal(command.length, 9);
  assert.equal(command[8], "Fix the bug described in the attached file.");

  const promptPath = command[7].replace(/^@/, "");
  assert.ok(promptPath.startsWith(join(directory, "agent", "bug-fix")));

  const prompt = readFileSync(promptPath, "utf8");
  assert.match(prompt, new RegExp(`new worktree on branch ${branch}`));
  assert.match(prompt, /Reporter's session: \/sessions\/reporter\.jsonl/);
  assert.match(prompt, /parse\(\) in src\/parse\.ts loses the final line\./);
});

test("adds a tab to the existing bugs session", async () => {
  const startBugFix = setup([{ session_id: "session:bugs", label: "bugs" }]);

  const started = await startBugFix({
    title: "Flaky retry",
    description: "Details.",
  });

  assert.equal(started.details.windowId, "window:added");
  assert.deepEqual(calls("rex")[1].slice(0, 6), [
    "window",
    "new",
    "-s",
    "session:bugs",
    "Flaky retry",
    "--focus=false",
  ]);
});

test("keeps a long bug report off the command line", async () => {
  const startBugFix = setup([{ session_id: "session:bugs", label: "bugs" }]);
  const description = "Long report line.\n".repeat(1_000);

  await startBugFix({ title: "Long report", description });

  const create = calls("rex")[1];
  const command = create.slice(create.indexOf("--") + 1);

  for (const argument of command) {
    assert.ok(argument.length < 200, `argument too long: ${argument.length}`);
  }

  const promptPath = command.at(-2)?.replace(/^@/, "") ?? "";
  assert.ok(readFileSync(promptPath, "utf8").includes(description));
});
