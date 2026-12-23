import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

// A repository with `files` committed on main and pushed to a bare origin, for tests that remove real worktrees. A
// fake `shirei` that does nothing goes first on PATH, so no test touches the real Shirei registry.
export function pushedRepository(files: Record<string, string>): string {
  const directory = mkdtempSync(join(tmpdir(), "git-test-repository-"));
  const origin = join(directory, "origin.git");
  const repository = join(directory, "repository");

  git(directory, "init", "-q", "--bare", "-b", "main", origin);
  git(directory, "init", "-q", "-b", "main", repository);

  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(repository, name), content);
  }

  git(repository, "add", ".");
  git(repository, "commit", "-q", "-m", "start");
  git(repository, "remote", "add", "origin", origin);
  git(repository, "push", "-q", "-u", "origin", "main");

  writeFileSync(join(directory, "shirei"), "#!/bin/sh\n", { mode: 0o755 });
  process.env.PATH = `${directory}:${process.env.PATH}`;

  return repository;
}

// Adds a worktree on a new branch from main, next to the repository.
export function addWorktree(repository: string, branch: string): string {
  const path = join(repository, "..", branch);

  git(repository, "worktree", "add", "-q", "-b", branch, path, "main");

  return path;
}
