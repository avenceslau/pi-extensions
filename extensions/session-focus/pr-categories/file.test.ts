import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, utimes, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  addPullRequestCategories,
  readPullRequestCategories,
  resolveCategoriesFilePath,
} from "./file.ts";

async function temporaryFilePath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "pr-categories-"));

  return join(directory, "state", "pr-categories.json");
}

test("adding categories keeps existing entries and lists every category", async () => {
  const path = await temporaryFilePath();

  await addPullRequestCategories(path, {
    categories: ["docs"],
    categoryByUrl: new Map([["https://github.com/owner/repo/pull/1", "ci"]]),
  });

  const merge = await addPullRequestCategories(path, {
    categories: [],
    categoryByUrl: new Map([
      ["https://github.com/owner/repo/pull/1", "anti-slop"],
      ["https://github.com/owner/repo/pull/2", "anti-slop"],
    ]),
  });

  const file = await readPullRequestCategories(path);

  assert.deepEqual(
    merge.added,
    new Map([["https://github.com/owner/repo/pull/2", "anti-slop"]]),
  );
  assert.deepEqual(merge.categories, ["anti-slop", "ci", "docs"]);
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
        categoryByUrl: new Map([[url, "ci"]]),
      }),
    ),
  );
  const file = await readPullRequestCategories(path);

  assert.deepEqual(Object.keys(file.pullRequests).sort(), [...urls].sort());
});

test("a lock whose holder process has exited is taken over at once", async () => {
  const path = await temporaryFilePath();
  const lockPath = `${path}.lock`;
  const exitedPid = spawnSync(process.execPath, ["-e", ""]).pid;
  await mkdir(lockPath, { recursive: true });
  await writeFile(
    join(lockPath, "owner"),
    JSON.stringify({ pid: exitedPid, token: "abandoned" }),
  );

  const merge = await addPullRequestCategories(path, {
    categories: [],
    categoryByUrl: new Map([["https://github.com/owner/repo/pull/1", "ci"]]),
  });

  assert.equal(merge.added.size, 1);
});

test("a lock left without an owner is taken over once old", async () => {
  const path = await temporaryFilePath();
  const lockPath = `${path}.lock`;
  const longAgo = new Date(Date.now() - 60_000);
  await mkdir(lockPath, { recursive: true });
  await utimes(lockPath, longAgo, longAgo);

  const merge = await addPullRequestCategories(path, {
    categories: [],
    categoryByUrl: new Map([["https://github.com/owner/repo/pull/1", "ci"]]),
  });

  assert.equal(merge.added.size, 1);
});

test("a file in another format is not overwritten", async () => {
  const path = await temporaryFilePath();
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify({ version: 2 }));

  await assert.rejects(
    addPullRequestCategories(path, {
      categories: ["ci"],
      categoryByUrl: new Map(),
    }),
    /not a version 1 pull request categories file/,
  );
});

test("the categories file defaults under ~/.local/state and expands ~ in a configured path", () => {
  assert.equal(
    resolveCategoriesFilePath(undefined),
    join(homedir(), ".local", "state", "pi-extensions", "pr-categories.json"),
  );
  assert.equal(
    resolveCategoriesFilePath("~/prs.json"),
    join(homedir(), "prs.json"),
  );
});
