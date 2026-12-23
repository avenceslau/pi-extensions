import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  addWorktree,
  pushedRepository,
} from "../shared/git-test-repository.ts";
import type { AgentState, PendingRemoval } from "./state.ts";
import {
  changedFiles,
  removePendingWorktrees,
  restoreFilesSetupChanged,
} from "./worktree.ts";

test("setup's edits to tracked files are put back, earlier changes are kept", async () => {
  const path = mkdtempSync(join(tmpdir(), "worktree-"));

  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args],
      {
        cwd: path,
      },
    );

  git("init", "-q");
  writeFileSync(join(path, "pnpm-lock.yaml"), "lock\n");
  writeFileSync(join(path, "notes.md"), "notes\n");
  git("add", ".");
  git("commit", "-q", "-m", "start");
  writeFileSync(join(path, "notes.md"), "an earlier run's change\n");

  const before = await changedFiles(path);

  writeFileSync(join(path, "pnpm-lock.yaml"), "lock\nrewritten by setup\n");
  await restoreFilesSetupChanged(path, before);

  assert.equal(readFileSync(join(path, "pnpm-lock.yaml"), "utf8"), "lock\n");
  assert.equal(
    readFileSync(join(path, "notes.md"), "utf8"),
    "an earlier run's change\n",
  );
});

function pendingState(pending: PendingRemoval[]): AgentState {
  return {
    checks: {},
    handled: {},
    attempts: {},
    queue: [],
    tabs: {},
    pendingRemovals: pending,
  };
}

test("a kept worktree is retried on every tick, logged once per reason, and dropped once removed", async () => {
  const repository = pushedRepository({ "notes.md": "notes\n" });
  const path = addWorktree(repository, "finished");

  const repositoryByUrl = new Map([
    ["github.com/owner/repo", { path: repository }],
  ]);

  const logged: string[] = [];
  const log = (message: string) => logged.push(message);

  const state = pendingState([
    {
      repository: "github.com/owner/repo",
      path,
      branch: "finished",
    },
  ]);

  writeFileSync(join(path, "draft.md"), "draft\n");
  await removePendingWorktrees(state, repositoryByUrl, log);
  await removePendingWorktrees(state, repositoryByUrl, log);

  assert.deepEqual(logged, [`kept ${path} for now: uncommitted changes`]);
  assert.equal(state.pendingRemovals.length, 1);

  rmSync(join(path, "draft.md"));
  await removePendingWorktrees(state, repositoryByUrl, log);

  assert.equal(logged.at(-1), `removed ${path}`);
  assert.equal(existsSync(path), false);
  assert.deepEqual(state.pendingRemovals, []);
});

test("a worktree is kept while its repository is not configured and removed once it is again", async () => {
  const repository = pushedRepository({ "notes.md": "notes\n" });
  const path = addWorktree(repository, "unconfigured");
  const logged: string[] = [];
  const log = (message: string) => logged.push(message);

  const state = pendingState([
    {
      repository: "github.com/owner/repo",
      path,
      branch: "unconfigured",
    },
  ]);

  await removePendingWorktrees(state, new Map(), log);
  await removePendingWorktrees(state, new Map(), log);
  assert.deepEqual(logged, [
    `kept ${path} for now: github.com/owner/repo is not configured`,
  ]);

  await removePendingWorktrees(
    state,
    new Map([["github.com/owner/repo", { path: repository }]]),
    log,
  );
  assert.equal(existsSync(path), false);
});

test("a pending removal is dropped when a tab uses the worktree again or it no longer exists", async () => {
  const repository = pushedRepository({ "notes.md": "notes\n" });
  const reused = addWorktree(repository, "reused");

  const worktree = {
    repository: "github.com/owner/repo",
    path: reused,
    branch: "reused",
  };

  const state = pendingState([
    worktree,
    {
      ...worktree,
      path: join(repository, "..", "deleted"),
      branch: "deleted",
    },
  ]);

  state.tabs.reused = {
    key: "reused",
    label: "!1 - Reused",
    windowId: "window",
    worktrees: [worktree],
    runIds: [],
  };

  await removePendingWorktrees(
    state,
    new Map([["github.com/owner/repo", { path: repository }]]),
    () => undefined,
  );

  assert.deepEqual(state.pendingRemovals, []);
  assert.equal(existsSync(reused), true);
});
