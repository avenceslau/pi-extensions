import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { backfillPullRequestCategories } from "./backfill.ts";
import { addPullRequestCategories, readPullRequestCategories } from "./file.ts";
import { focusLine, toolCallLine, toolResultLine } from "./test-sessions.ts";

test("backfill categorizes each session's new pull requests in one call", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pr-backfill-"));
  const filePath = join(directory, "pr-categories.json");
  const sessionPath = join(directory, "session.jsonl");
  const otherSessionPath = join(directory, "other.jsonl");

  await addPullRequestCategories(filePath, {
    categories: ["ci"],
    categoryByUrl: new Map([["https://github.com/owner/repo/pull/1", "ci"]]),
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
      {
        path: sessionPath,
        created: new Date("2026-01-02T00:00:00Z"),
        firstMessage: "Add a lint rule",
      },
      {
        path: otherSessionPath,
        created: new Date("2026-01-01T00:00:00Z"),
        firstMessage: "Look around",
      },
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
    pullRequestsLeftUncategorized: 0,
    failedSessions: 0,
    addedCategories: ["anti-slop"],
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

function openedPullRequestLines(id: string, url: string): string[] {
  return [
    toolCallLine(id, "bash", { command: "gh pr create --fill" }),
    toolResultLine(id, "bash", url),
  ];
}

test("a pull request goes to the oldest session that reports it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pr-backfill-"));
  const filePath = join(directory, "pr-categories.json");
  const olderPath = join(directory, "older.jsonl");
  const newerPath = join(directory, "newer.jsonl");
  const url = "https://github.com/owner/repo/pull/1";

  await writeFile(
    olderPath,
    [focusLine({ category: "ci" }), ...openedPullRequestLines("1", url)].join(
      "\n",
    ),
  );
  await writeFile(
    newerPath,
    [focusLine({ category: "docs" }), ...openedPullRequestLines("1", url)].join(
      "\n",
    ),
  );

  await backfillPullRequestCategories({
    filePath,
    sessions: [
      {
        path: newerPath,
        created: new Date("2026-02-01T00:00:00Z"),
        firstMessage: "",
      },
      {
        path: olderPath,
        created: new Date("2026-01-01T00:00:00Z"),
        firstMessage: "",
      },
    ],
    categorize: async () => undefined,
  });
  const file = await readPullRequestCategories(filePath);

  assert.equal(file.pullRequests[url]?.category, "ci");
});

test("a failed model request still saves the categories a session already had", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pr-backfill-"));
  const filePath = join(directory, "pr-categories.json");
  const sessionPath = join(directory, "session.jsonl");

  await writeFile(
    sessionPath,
    [
      focusLine({ category: "ci" }),
      ...openedPullRequestLines("1", "https://github.com/owner/repo/pull/1"),
      focusLine({ category: "" }),
      ...openedPullRequestLines("2", "https://github.com/owner/repo/pull/2"),
    ].join("\n"),
  );

  const summary = await backfillPullRequestCategories({
    filePath,
    sessions: [
      {
        path: sessionPath,
        created: new Date("2026-01-01T00:00:00Z"),
        firstMessage: "",
      },
    ],
    categorize: async () => {
      throw new Error("model unavailable");
    },
  });

  const file = await readPullRequestCategories(filePath);

  assert.deepEqual(Object.keys(file.pullRequests), [
    "https://github.com/owner/repo/pull/1",
  ]);
  assert.equal(summary.categorized, 1);
  assert.equal(summary.failedSessions, 1);
  assert.equal(summary.lastError, "model unavailable");
});

test("running the backfill again keeps existing entries and adds nothing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pr-backfill-"));
  const filePath = join(directory, "pr-categories.json");
  const sessionPath = join(directory, "session.jsonl");
  const url = "https://github.com/owner/repo/pull/1";

  await writeFile(sessionPath, openedPullRequestLines("1", url).join("\n"));

  const backfill = (category: string) =>
    backfillPullRequestCategories({
      filePath,
      sessions: [
        {
          path: sessionPath,
          created: new Date("2026-01-01T00:00:00Z"),
          firstMessage: "",
        },
      ],
      categorize: async () => category,
    });

  await backfill("ci");
  const before = await readPullRequestCategories(filePath);
  const summary = await backfill("docs");
  const after = await readPullRequestCategories(filePath);

  assert.equal(summary.categorized, 0);
  assert.deepEqual(after, before);
});
