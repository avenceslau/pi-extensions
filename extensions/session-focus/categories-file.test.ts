import assert from "node:assert/strict";
import { mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  addPullRequestCategories,
  readPullRequestCategories,
} from "./categories-file.ts";

async function temporaryFilePath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pr-categories-"));

  return join(directory, "state", "pr-categories.json");
}

test("adding categories keeps existing entries and lists every category", async () => {
  const path = await temporaryFilePath();

  await addPullRequestCategories(path, {
    categories: ["docs"],
    pullRequests: new Map([["https://github.com/owner/repo/pull/1", "ci"]]),
  });

  const added = await addPullRequestCategories(path, {
    categories: [],
    pullRequests: new Map([
      ["https://github.com/owner/repo/pull/1", "anti-slop"],
      ["https://github.com/owner/repo/pull/2", "anti-slop"],
    ]),
  });

  const file = await readPullRequestCategories(path);

  assert.equal(added, 1);
  assert.deepEqual(file.categories, ["anti-slop", "ci", "docs"]);
  assert.equal(
    file.pullRequests["https://github.com/owner/repo/pull/1"]?.category,
    "ci",
  );
  assert.match(
    file.pullRequests["https://github.com/owner/repo/pull/2"]?.updatedAt ?? "",
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/,
  );
});

test("concurrent writers do not lose each other's entries", async () => {
  const path = await temporaryFilePath();

  const urls = Array.from(
    { length: 20 },
    (_, index) => `https://github.com/owner/repo/pull/${index}`,
  );

  await Promise.all(
    urls.map((url) =>
      addPullRequestCategories(path, {
        categories: [],
        pullRequests: new Map([[url, "ci"]]),
      }),
    ),
  );
  const file = await readPullRequestCategories(path);

  assert.deepEqual(Object.keys(file.pullRequests).sort(), [...urls].sort());
});

test("a lock left behind by a dead writer is taken over once stale", async () => {
  const path = await temporaryFilePath();
  const lockPath = `${path}.lock`;
  const longAgo = new Date(Date.now() - 60_000);
  await mkdir(lockPath, { recursive: true });
  await utimes(lockPath, longAgo, longAgo);

  const added = await addPullRequestCategories(path, {
    categories: [],
    pullRequests: new Map([["https://github.com/owner/repo/pull/1", "ci"]]),
  });

  assert.equal(added, 1);
});

test("a file in another format is not overwritten", async () => {
  const path = await temporaryFilePath();
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify({ version: 2 }));

  await assert.rejects(
    addPullRequestCategories(path, {
      categories: ["ci"],
      pullRequests: new Map(),
    }),
    /not a version 1 pull request categories file/,
  );
});
