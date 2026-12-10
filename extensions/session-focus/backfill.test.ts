import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { backfillPullRequestCategories } from "./backfill.ts";
import {
  addPullRequestCategories,
  readPullRequestCategories,
} from "./categories-file.ts";
import { focusLine, toolCallLine, toolResultLine } from "./test-sessions.ts";

test("backfill categorizes each session's new pull requests in one call", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pr-backfill-"));
  const filePath = join(directory, "pr-categories.json");
  const sessionPath = join(directory, "session.jsonl");
  const otherSessionPath = join(directory, "other.jsonl");

  await addPullRequestCategories(filePath, {
    categories: ["ci"],
    pullRequests: new Map([["https://github.com/owner/repo/pull/1", "ci"]]),
  });
  await writeFile(
    sessionPath,
    [
      focusLine({ feature: "Lint rules", task: "Adding a rule" }),
      toolCallLine("1", "bash", {
        command: "shirei stack submit --branch top",
      }),
      toolResultLine(
        "1",
        "bash",
        [
          "submitted base\tbase=main\turl=https://github.com/owner/repo/pull/1",
          "submitted top\tbase=base\turl=https://github.com/owner/repo/pull/2",
          "submitted top2\tbase=top\turl=https://github.com/owner/repo/pull/3",
        ].join("\n"),
      ),
    ].join("\n"),
  );
  await writeFile(otherSessionPath, focusLine({ feature: "Nothing opened" }));

  const calls: {
    labels: string[];
    urls: string[];
    categories: readonly string[];
  }[] = [];

  const summary = await backfillPullRequestCategories({
    filePath,
    sessions: [
      { path: sessionPath, firstMessage: "Add a lint rule" },
      { path: otherSessionPath, firstMessage: "Look around" },
    ],
    categorize: async (session, categories) => {
      calls.push({
        labels: session.focusLabels,
        urls: session.pullRequestUrls,
        categories,
      });

      return "Anti Slop";
    },
  });

  const file = await readPullRequestCategories(filePath);

  assert.deepEqual(calls, [
    {
      labels: ["Working on Lint rules | Doing Adding a rule"],
      urls: [
        "https://github.com/owner/repo/pull/2",
        "https://github.com/owner/repo/pull/3",
      ],
      categories: ["ci"],
    },
  ]);
  assert.deepEqual(summary, {
    sessionsWithPullRequests: 1,
    categorized: 2,
    uncategorized: 0,
    failedSessions: 0,
    categories: ["anti-slop"],
  });
  assert.equal(
    file.pullRequests["https://github.com/owner/repo/pull/1"]?.category,
    "ci",
  );
  assert.equal(
    file.pullRequests["https://github.com/owner/repo/pull/3"]?.category,
    "anti-slop",
  );
  assert.deepEqual(file.categories, ["anti-slop", "ci"]);
});
