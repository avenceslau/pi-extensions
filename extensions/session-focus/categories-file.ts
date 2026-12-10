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

// A holder that dies leaves the lock behind; waiters take it over after this long. Holders keep it for milliseconds.
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 30_000;
const LOCK_RETRY_MS = 25;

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

async function isStaleLock(lockPath: string): Promise<boolean> {
  try {
    return Date.now() - (await stat(lockPath)).mtimeMs > LOCK_STALE_MS;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return false;
    }

    throw error;
  }
}

async function withExclusiveLock<T>(
  path: string,
  work: () => Promise<T>,
): Promise<T> {
  const lockPath = `${path}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;

  for (;;) {
    try {
      await mkdir(lockPath);
      break;
    } catch (error) {
      if (!hasErrorCode(error, "EEXIST")) {
        throw error;
      }
    }

    if (await isStaleLock(lockPath)) {
      await rm(lockPath, { recursive: true, force: true });
      continue;
    }

    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${lockPath}`);
    }

    await sleep(LOCK_RETRY_MS);
  }

  try {
    return await work();
  } finally {
    await rm(lockPath, { recursive: true, force: true });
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
): Promise<number> {
  await mkdir(dirname(path), { recursive: true });

  return withExclusiveLock(path, async () => {
    const file = await readPullRequestCategories(path);
    const updatedAt = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    let added = 0;

    for (const [url, category] of update.pullRequests) {
      if (file.pullRequests[url]) {
        continue;
      }

      file.pullRequests[url] = { category, updatedAt };
      added += 1;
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

    if (added === 0 && sameList(categories, file.categories)) {
      return 0;
    }

    const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    const contents = { ...file, categories };
    await writeFile(temporaryPath, `${JSON.stringify(contents, null, 2)}\n`);
    await rename(temporaryPath, path);

    return added;
  });
}
