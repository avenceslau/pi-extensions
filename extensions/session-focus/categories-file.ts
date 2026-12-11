import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const PullRequestCategoriesSchema = Type.Object({
  version: Type.Literal(1),
  categories: Type.Array(Type.String()),
  pullRequests: Type.Record(
    Type.String(),
    Type.Object({
      category: Type.String(),
      updatedAt: Type.String(),
    }),
  ),
});

export type PullRequestCategories = Static<typeof PullRequestCategoriesSchema>;

export interface CategoryUpdate {
  // Categories set on sessions, listed even before any pull request has them.
  categories: readonly string[];
  // Category by canonical pull request URL; URLs already in the file keep their entry.
  pullRequests: ReadonlyMap<string, string>;
}

export interface CategoryMerge {
  // Category by URL of the pull requests this merge added.
  added: Map<string, string>;
  // Every category in the file after the merge.
  categories: string[];
}

// Holders keep the lock for milliseconds. A lock whose holder process is gone, or that is older than this, was
// abandoned; the age limit covers a recycled process id.
const LOCK_ABANDONED_MS = 60_000;
// Covers a lock created but not yet given its owner file.

const OWNERLESS_LOCK_ABANDONED_MS = 10_000;
const LOCK_WAIT_MS = 30_000;
const LOCK_RETRY_MS = 25;

const LockOwnerSchema = Type.Object({
  pid: Type.Integer(),
  token: Type.String(),
});

type LockOwner = Static<typeof LockOwnerSchema>;

class LockLostError extends Error {}

export function resolveCategoriesFilePath(
  configured: string | undefined,
): string {
  if (!configured) {
    return join(
      homedir(),
      ".local",
      "state",
      "pi-extensions",
      "pr-categories.json",
    );
  }

  return configured.replace(/^~(?=\/|$)/, homedir());
}

function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export async function readPullRequestCategories(
  path: string,
): Promise<PullRequestCategories> {
  let text: string;

  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return {
        version: 1,
        categories: [],
        pullRequests: {},
      };
    }

    throw error;
  }

  const value: unknown = JSON.parse(text);

  if (!Value.Check(PullRequestCategoriesSchema, value)) {
    throw new Error(`${path} is not a version 1 pull request categories file`);
  }

  return value;
}

async function readLockOwner(lockPath: string): Promise<LockOwner | undefined> {
  try {
    const owner: unknown = JSON.parse(
      await readFile(join(lockPath, "owner"), "utf8"),
    );

    return Value.Check(LockOwnerSchema, owner) ? owner : undefined;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT") || error instanceof SyntaxError) {
      return undefined;
    }

    throw error;
  }
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    return !hasErrorCode(error, "ESRCH");
  }
}

async function isAbandoned(
  lockPath: string,
  owner: LockOwner | undefined,
): Promise<boolean> {
  let ageMs: number;

  try {
    ageMs = Date.now() - (await stat(lockPath)).mtimeMs;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return false;
    }

    throw error;
  }

  if (!owner) {
    return ageMs > OWNERLESS_LOCK_ABANDONED_MS;
  }

  return !isProcessRunning(owner.pid) || ageMs > LOCK_ABANDONED_MS;
}

// The abandoned lock is moved aside before it is removed, so a waiter that judged it abandoned after another waiter
// had already replaced it finds the replacement's owner in what it moved and puts that live lock back.
async function removeAbandonedLock(
  lockPath: string,
  abandonedOwner: LockOwner | undefined,
): Promise<void> {
  const movedPath = `${lockPath}.${randomUUID()}.abandoned`;

  try {
    await rename(lockPath, movedPath);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return;
    }

    throw error;
  }

  const movedOwner = await readLockOwner(movedPath);

  if (movedOwner?.token === abandonedOwner?.token) {
    await rm(movedPath, { recursive: true, force: true });

    return;
  }

  try {
    await rename(movedPath, lockPath);
  } catch {
    // Someone took the lock meanwhile; its earlier holder finds it lost before writing and retries.
    await rm(movedPath, { recursive: true, force: true });
  }
}

async function acquireLock(lockPath: string): Promise<string> {
  const token = randomUUID();
  const deadline = Date.now() + LOCK_WAIT_MS;

  for (;;) {
    try {
      await mkdir(lockPath);
      await writeFile(
        join(lockPath, "owner"),
        JSON.stringify({ pid: process.pid, token }),
      );

      return token;
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST") && !hasErrorCode(error, "ENOENT")) {
        throw error;
      }
    }

    const owner = await readLockOwner(lockPath);

    if (await isAbandoned(lockPath, owner)) {
      await removeAbandonedLock(lockPath, owner);
      continue;
    }

    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${lockPath}`);
    }

    await sleep(LOCK_RETRY_MS);
  }
}

async function holdsLock(lockPath: string, token: string): Promise<boolean> {
  return (await readLockOwner(lockPath))?.token === token;
}

// `work` calls `confirmLock` right before it writes; a lost lock makes the whole read, merge, and write run again.
async function withExclusiveLock<T>(
  path: string,
  work: (confirmLock: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const lockPath = `${path}.lock`;

  for (;;) {
    const token = await acquireLock(lockPath);

    const confirmLock = async () => {
      if (!(await holdsLock(lockPath, token))) {
        throw new LockLostError(`lost the lock on ${path}`);
      }
    };

    try {
      return await work(confirmLock);
    } catch (error) {
      if (!(error instanceof LockLostError)) {
        throw error;
      }
    } finally {
      if (await holdsLock(lockPath, token)) {
        await rm(lockPath, { recursive: true, force: true });
      }
    }
  }
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

// Other sessions write the same file, so the merge runs under a lock against what is on disk now and the result
// replaces the file in one rename.
export async function addPullRequestCategories(
  path: string,
  update: CategoryUpdate,
): Promise<CategoryMerge> {
  await mkdir(dirname(path), { recursive: true });

  return withExclusiveLock(path, async (confirmLock) => {
    const file = await readPullRequestCategories(path);
    const updatedAt = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    const added = new Map<string, string>();

    for (const [url, category] of update.pullRequests) {
      if (file.pullRequests[url]) {
        continue;
      }

      file.pullRequests[url] = { category, updatedAt };
      added.set(url, category);
    }

    const recordedCategories = Object.values(file.pullRequests).map(
      (entry) => entry.category,
    );

    const categories = [
      ...new Set([
        ...file.categories,
        ...update.categories,
        ...recordedCategories,
      ]),
    ].sort();

    if (added.size === 0 && sameList(categories, file.categories)) {
      return { added, categories };
    }

    const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    const contents = { ...file, categories };
    await writeFile(temporaryPath, `${JSON.stringify(contents, null, 2)}\n`);

    try {
      await confirmLock();
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }

    await rename(temporaryPath, path);

    return { added, categories };
  });
}
