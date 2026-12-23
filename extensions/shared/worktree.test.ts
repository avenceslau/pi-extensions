import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { addWorktree, git, pushedRepository } from "./git-test-repository.ts";
import { removeWorktree } from "./worktree.ts";

const LOCKFILE = `lockfileVersion: '9.0'

importers:

  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.0.0
        version: 12.0.0

packages:

  '@pnpm/exe.darwin-arm64@12.0.0':
    resolution: {integrity: sha512-a}
    cpu: [arm64]
    os: [darwin]

  pnpm@12.0.0:
    resolution: {integrity: sha512-b}

snapshots:

  '@pnpm/exe.darwin-arm64@12.0.0':
    optional: true

  pnpm@12.0.0: {}
`;

// What a newer pnpm writes to LOCKFILE when it runs any command.
const LOCKFILE_WITH_PNPM_EXECUTABLE = `lockfileVersion: '9.0'

importers:

  .:
    packageManagerDependencies:
      '@pnpm/exe':
        specifier: 12.0.0
        version: 12.0.0
      pnpm:
        specifier: 12.0.0
        version: 12.0.0

packages:

  '@pnpm/exe.darwin-arm64@12.0.0':
    resolution: {integrity: sha512-a}
    cpu: [arm64]
    os: [darwin]

  '@pnpm/exe@12.0.0':
    resolution: {integrity: sha512-c}
    engines: {node: '>=18.*'}
    hasBin: true

  pnpm@12.0.0:
    resolution: {integrity: sha512-b}

snapshots:

  '@pnpm/exe.darwin-arm64@12.0.0':
    optional: true

  '@pnpm/exe@12.0.0':
    optionalDependencies:
      '@pnpm/exe.darwin-arm64': 12.0.0

  pnpm@12.0.0: {}
`;

function worktreeWithLockfile(branch: string) {
  const repository = pushedRepository({ "pnpm-lock.yaml": LOCKFILE });

  return {
    repository,
    path: addWorktree(repository, branch),
  };
}

test("a lockfile change that only adds pnpm's own entries is put back and the worktree removed", async () => {
  const { repository, path } = worktreeWithLockfile("install-only");

  writeFileSync(join(path, "pnpm-lock.yaml"), LOCKFILE_WITH_PNPM_EXECUTABLE);

  assert.equal(
    await removeWorktree(repository, path, "install-only"),
    undefined,
  );
  assert.equal(existsSync(path), false);
  assert.equal(git(repository, "branch", "--list", "install-only"), "");
});

test("a lockfile with a dependency change is kept", async () => {
  const { repository, path } = worktreeWithLockfile("new-dependency");

  const withDependency = LOCKFILE_WITH_PNPM_EXECUTABLE.replace(
    "    packageManagerDependencies:\n",
    [
      "    dependencies:",
      "      left-pad:",
      "        specifier: 1.3.0",
      "        version: 1.3.0",
      "    packageManagerDependencies:",
      "",
    ].join("\n"),
  );

  writeFileSync(join(path, "pnpm-lock.yaml"), withDependency);

  assert.equal(
    await removeWorktree(repository, path, "new-dependency"),
    "uncommitted changes",
  );
  assert.equal(
    readFileSync(join(path, "pnpm-lock.yaml"), "utf8"),
    withDependency,
  );
});

test("a branch with a commit on no remote is kept", async () => {
  const { repository, path } = worktreeWithLockfile("unpushed");

  writeFileSync(join(path, "notes.md"), "notes\n");
  git(path, "add", "notes.md");
  git(path, "commit", "-q", "-m", "notes");

  assert.equal(
    await removeWorktree(repository, path, "unpushed"),
    "1 commit(s) on no remote",
  );
  assert.equal(existsSync(path), true);
});

test("a lockfile with only a blank line added is kept", async () => {
  const { repository, path } = worktreeWithLockfile("blank-line");

  writeFileSync(join(path, "pnpm-lock.yaml"), `${LOCKFILE}\n`);

  assert.equal(
    await removeWorktree(repository, path, "blank-line"),
    "uncommitted changes",
  );
});

test("a commit fetched without a remote-tracking branch is not unpushed work", async () => {
  const { repository, path } = worktreeWithLockfile("review");

  git(path, "commit", "-q", "--allow-empty", "-m", "someone else's commit");

  const fetched = git(path, "rev-parse", "HEAD");

  git(path, "commit", "-q", "--allow-empty", "-m", "local commit");
  assert.equal(
    await removeWorktree(repository, path, "review", fetched),
    "1 commit(s) on no remote",
  );

  git(path, "reset", "-q", "--hard", fetched);
  assert.equal(
    await removeWorktree(repository, path, "review", fetched),
    undefined,
  );
});

test("unpushed commits are kept after the worktree switched to another branch", async () => {
  const { repository, path } = worktreeWithLockfile("left-behind");

  writeFileSync(join(path, "notes.md"), "notes\n");
  git(path, "add", "notes.md");
  git(path, "commit", "-q", "-m", "notes");
  git(path, "switch", "-q", "-c", "other", "origin/main");

  assert.equal(
    await removeWorktree(repository, path, "left-behind"),
    "1 commit(s) on no remote",
  );
});

test("a worktree with a process running in it is kept", async (context) => {
  const { repository, path } = worktreeWithLockfile("in-use");
  const sleeper = spawn("sleep", ["60"], { cwd: path });

  context.after(() => sleeper.kill());
  await new Promise((resolveSpawn) => sleeper.once("spawn", resolveSpawn));

  assert.equal(
    await removeWorktree(repository, path, "in-use"),
    "a process is running in it",
  );
  assert.equal(existsSync(path), true);
});
