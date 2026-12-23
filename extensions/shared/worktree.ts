import { readFile, realpath } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { runProgram } from "./exec.ts";

export interface PreparedWorktree {
  path: string;
  gitDirectory: string;
  // The commit fetched from origin that the branch starts at.
  startCommit: string;
  // The worktree had uncommitted changes, so it was left where it was instead of moved to the start.
  keptUncommittedChanges: boolean;
}

export interface WorktreeRequest {
  branch: string;
  // Refs to fetch from origin first.
  fetch: string[];
  // The commit or ref to start the branch at.
  start: string;
}

// Creates the branch's worktree with Shirei, or reuses it. A clean reused worktree is moved to the start commit; a
// dirty one is left alone so earlier work is never discarded.
export async function prepareWorktree(
  repositoryPath: string,
  worktree: WorktreeRequest,
): Promise<PreparedWorktree> {
  await runProgram("git", ["fetch", "origin", ...worktree.fetch], {
    cwd: repositoryPath,
  });

  const start = await runProgram(
    "git",
    ["rev-parse", `${worktree.start}^{commit}`],
    {
      cwd: repositoryPath,
    },
  );

  const output = await runProgram(
    "shirei",
    [
      "branch",
      worktree.branch,
      "--base",
      start,
      "--no-open",
      "--print-path",
      "--install=none",
    ],
    { cwd: repositoryPath },
  );

  const path = output.split("\n").at(-1)?.trim();

  if (!path) {
    throw new Error(
      `shirei branch ${worktree.branch} printed no worktree path`,
    );
  }

  const status = await runProgram("git", ["status", "--porcelain"], {
    cwd: path,
  });

  const gitDirectory = resolve(
    path,
    await runProgram("git", ["rev-parse", "--git-common-dir"], { cwd: path }),
  );

  const keptUncommittedChanges = status !== "";

  if (!keptUncommittedChanges) {
    await runProgram("git", ["reset", "--hard", start], { cwd: path });
  }

  return {
    path,
    gitDirectory,
    startCommit: start,
    keptUncommittedChanges,
  };
}

// The worktrees among `paths` in which some process has its working directory.
export async function worktreesInUse(paths: string[]): Promise<Set<string>> {
  const output = await runProgram("lsof", ["-a", "-d", "cwd", "-Fn"]);
  const directories: string[] = [];

  for (const line of output.split("\n")) {
    if (line.startsWith("n")) {
      directories.push(line.slice(1));
    }
  }

  const inUse = new Set<string>();

  for (const path of paths) {
    const root = await realpath(path);

    const used = directories.some(
      (directory) =>
        directory === root || directory.startsWith(`${root}${sep}`),
    );

    if (used) {
      inUse.add(path);
    }
  }

  return inUse;
}

// The path of each line of a YAML document, from its top-level key down to its own key, for indented block mappings
// such as a pnpm lockfile.
function yamlKeyPath(lines: string[], index: number): string[] {
  const keys: string[] = [];
  let indent = Number.POSITIVE_INFINITY;

  for (let current = index; current >= 0 && indent > 0; current -= 1) {
    const line = lines[current];
    const lineIndent = line.length - line.trimStart().length;

    if (line.trim() === "" || lineIndent >= indent) {
      continue;
    }

    const key = line.trim().replace(/:( .*)?$/, "");

    keys.unshift(key.replace(/^'(.*)'$/, "$1"));
    indent = lineIndent;
  }

  return keys;
}

// pnpm's own `@pnpm/exe` package: in an importer's packageManagerDependencies, or as a packages or snapshots entry.
function isPnpmExecutableEntry(keys: string[]): boolean {
  const [section, packageOrImporter = "", dependencyGroup, dependencyName] =
    keys;

  if (section === "packages" || section === "snapshots") {
    return /^@pnpm\/exe@[^@\s]+$/.test(packageOrImporter);
  }

  return (
    section === "importers" &&
    dependencyGroup === "packageManagerDependencies" &&
    dependencyName === "@pnpm/exe"
  );
}

// Newer pnpm versions add their own `@pnpm/exe` entries to the lockfile on every command, so an agent's worktree ends
// up with a lockfile change nobody made. Only a diff that adds just those entries counts.
async function lockfileHasOnlyPnpmExecutableAdded(
  worktreePath: string,
  lockfile: string,
): Promise<boolean> {
  const diff = await runProgram(
    "git",
    ["diff", "--unified=0", "--no-color", "--no-ext-diff", "--", lockfile],
    { cwd: worktreePath },
  );

  const content = await readFile(join(worktreePath, lockfile), "utf8");
  const lines = content.split("\n");

  const hunks = [
    ...diff.matchAll(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm),
  ];

  if (hunks.length === 0) {
    return false;
  }

  for (const [, removedCount = "1", addedStart, addedCount = "1"] of hunks) {
    if (removedCount !== "0") {
      return false;
    }

    const firstLine = Number(addedStart) - 1;
    const addedLines: number[] = [];

    for (let offset = 0; offset < Number(addedCount); offset += 1) {
      // Blank lines separate entries.
      if (lines[firstLine + offset].trim() !== "") {
        addedLines.push(firstLine + offset);
      }
    }

    const addsOnlyPnpmExecutable =
      addedLines.length > 0 &&
      addedLines.every((index) =>
        isPnpmExecutableEntry(yamlKeyPath(lines, index)),
      );

    if (!addsOnlyPnpmExecutable) {
      return false;
    }
  }

  return true;
}

// Puts back the lockfile when the worktree's only change is pnpm adding its own entries to it.
async function restorePnpmOnlyLockfileChange(
  worktreePath: string,
): Promise<void> {
  const status = await runProgram("git", ["status", "--porcelain=v2"], {
    cwd: worktreePath,
  });

  const entries = status.split("\n");
  const [kind, change, ...fields] = entries[0].split(" ");
  const lockfile = fields.at(-1) ?? "";

  if (
    entries.length !== 1 ||
    kind !== "1" ||
    change !== ".M" ||
    basename(lockfile) !== "pnpm-lock.yaml"
  ) {
    return;
  }

  if (await lockfileHasOnlyPnpmExecutableAdded(worktreePath, lockfile)) {
    await runProgram("git", ["checkout", "--", lockfile], {
      cwd: worktreePath,
    });
  }
}

// Removes a worktree and its branch, and returns undefined; or returns why it kept them. A worktree is kept while a
// process runs in it, when its branch has commits on no remote, or when it has uncommitted changes other than pnpm's
// own lockfile entries, which are put back. `startCommit` came from origin but may be on no remote-tracking branch, as a
// pull request's head is, so it and its ancestors do not count as unpushed.
export async function removeWorktree(
  repositoryPath: string,
  path: string,
  branch: string,
  startCommit?: string,
): Promise<string | undefined> {
  if ((await worktreesInUse([path])).size > 0) {
    return "a process is running in it";
  }

  const unpushed = await runProgram(
    "git",
    [
      "rev-list",
      "HEAD",
      branch,
      "--not",
      "--remotes",
      ...(startCommit ? [startCommit] : []),
    ],
    { cwd: path },
  );

  if (unpushed !== "") {
    return `${unpushed.split("\n").length} commit(s) on no remote`;
  }

  await restorePnpmOnlyLockfileChange(path);

  const status = await runProgram("git", ["status", "--porcelain"], {
    cwd: path,
  });

  if (status !== "") {
    return "uncommitted changes";
  }

  await runProgram("git", ["worktree", "remove", path], {
    cwd: repositoryPath,
  });
  await runProgram("git", ["branch", "-D", branch], { cwd: repositoryPath });
  await runProgram("shirei", ["worktrees", "prune", "--missing"]);

  return undefined;
}
