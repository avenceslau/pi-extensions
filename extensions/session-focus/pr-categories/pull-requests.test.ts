import assert from "node:assert/strict";
import test from "node:test";
import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import {
  findCreatedPullRequestUrls,
  findPullRequestUrls,
  findSessionPullRequests,
} from "./pull-requests.ts";
import {
  focusLine,
  onBranch,
  toolCallLine,
  toolResultLine,
} from "./test-sessions.ts";

function bashResult(command: string, text: string, isError = false) {
  return {
    toolName: "bash",
    input: { command },
    content: [{ type: "text", text }],
    isError,
  };
}

test("pull request URLs are reduced to their canonical web URL", () => {
  const text = [
    "http://github.com/owner/repo/pull/12/files?diff=split#top",
    "[link](https://git.example.com/group/sub/project/-/merge_requests/7/diffs)",
    "https://github.com/owner/repo/pull/12/",
    "https://github.com/owner/repo/issues/3",
    "https://github.com/owner/repo/tree/main/pull/4",
  ].join("\n");

  assert.deepEqual(findPullRequestUrls(text), [
    "https://github.com/owner/repo/pull/12",
    "https://git.example.com/group/sub/project/-/merge_requests/7",
  ]);
});

test("shirei_pr_create counts only reviews it created", () => {
  const prCreateResult = (text: string) => ({
    toolName: "shirei_pr_create",
    input: {},
    content: [{ type: "text", text }],
    isError: false,
  });

  assert.deepEqual(
    findCreatedPullRequestUrls(
      prCreateResult(
        "created branch=a\tbase=main\turl=https://github.com/owner/repo/pull/5\nupdated stack links branch=b\turl=https://github.com/owner/repo/pull/4",
      ),
    ),
    ["https://github.com/owner/repo/pull/5"],
  );
  assert.deepEqual(
    findCreatedPullRequestUrls(
      prCreateResult(
        "existing branch=a\tbase=main\turl=https://github.com/owner/repo/pull/5",
      ),
    ),
    [],
  );
});

test("gh and glab count the URL they print on its own line", () => {
  const output = [
    "Creating merge request for topic into main in group/project",
    "",
    "https://git.example.com/group/project/-/merge_requests/9",
    "See [the parent](https://git.example.com/group/project/-/merge_requests/8)",
  ].join("\n");

  assert.deepEqual(
    findCreatedPullRequestUrls(bashResult("glab mr create --fill", output)),
    ["https://git.example.com/group/project/-/merge_requests/9"],
  );
  assert.deepEqual(
    findCreatedPullRequestUrls(
      bashResult(
        "gh pr create --fill 2>&1 | tail -2",
        'a pull request for branch "topic" into branch "main" already exists:\nhttps://github.com/owner/repo/pull/3',
      ),
    ),
    [],
  );
  assert.deepEqual(
    findCreatedPullRequestUrls(
      bashResult(
        "gh pr create --fill",
        "https://github.com/owner/repo/pull/3",
        true,
      ),
    ),
    [],
  );
});

test("a standalone http URL from a self-hosted forge counts as https", () => {
  assert.deepEqual(
    findCreatedPullRequestUrls(
      bashResult(
        "glab mr create --fill",
        "http://git.example.com/group/project/-/merge_requests/4",
      ),
    ),
    ["https://git.example.com/group/project/-/merge_requests/4"],
  );
});

test("a create that runs only when viewing fails does not count", () => {
  assert.deepEqual(
    findCreatedPullRequestUrls(
      bashResult(
        "gh pr view 42 --json url -q .url || gh pr create --fill",
        "https://github.com/owner/repo/pull/42",
      ),
    ),
    [],
  );
});

test("URLs from commands that only view reviews do not count", () => {
  assert.deepEqual(
    findCreatedPullRequestUrls(
      bashResult(
        "gh pr view 3 --json url -q .url",
        "https://github.com/owner/repo/pull/3",
      ),
    ),
    [],
  );
});

test("output cut to a width is not trusted to hold whole URLs", () => {
  assert.deepEqual(
    findCreatedPullRequestUrls(
      bashResult(
        "shirei stack submit --branch top 2>&1 | cut -c1-90",
        "submitted top\tbase=main\turl=https://github.com/owner/repo/pull/2",
      ),
    ),
    [],
  );
});

test("shirei stack submit counts the reviews it submitted", () => {
  const output = [
    "submitted base-branch\tbase=main\turl=https://github.com/owner/repo/pull/28",
    "submitted top-branch\tbase=base-branch\turl=https://github.com/owner/repo/pull/29",
    "1. [other](https://github.com/owner/repo/pull/20)",
  ].join("\n");

  assert.deepEqual(
    findCreatedPullRequestUrls(
      bashResult("shirei stack submit --branch top-branch", output),
    ),
    [
      "https://github.com/owner/repo/pull/28",
      "https://github.com/owner/repo/pull/29",
    ],
  );
});

test("each pull request takes the category in force when it was opened, or the next one set", () => {
  const entries = parseSessionEntries(
    [
      toolCallLine("1", "bash", { command: "gh pr create --fill" }),
      toolResultLine("1", "bash", "https://github.com/owner/repo/pull/1"),
      focusLine({ feature: "CI", task: "Fixing jobs", category: "ci" }),
      toolCallLine("2", "shirei_pr_create", {}),
      toolResultLine(
        "2",
        "shirei_pr_create",
        "created branch=b\tbase=main\turl=https://github.com/owner/repo/pull/2",
      ),
      focusLine({ category: "docs" }),
      toolCallLine("3", "bash", { command: "gh pr create --fill" }),
      toolResultLine("3", "bash", "https://github.com/owner/repo/pull/3"),
    ].join("\n"),
  );

  assert.deepEqual(findSessionPullRequests(entries), [
    { url: "https://github.com/owner/repo/pull/1", category: "ci" },
    { url: "https://github.com/owner/repo/pull/2", category: "ci" },
    { url: "https://github.com/owner/repo/pull/3", category: "docs" },
  ]);
});

test("pull requests opened before any category stay uncategorized", () => {
  const entries = parseSessionEntries(
    [
      focusLine({ feature: "CI", task: "Fixing jobs" }),
      toolCallLine("1", "bash", { command: "gh pr create --fill" }),
      toolResultLine("1", "bash", "https://github.com/owner/repo/pull/1"),
    ].join("\n"),
  );

  assert.deepEqual(findSessionPullRequests(entries), [
    { url: "https://github.com/owner/repo/pull/1", category: undefined },
  ]);
});

test("a pull request opened after returning to an earlier entry takes that branch's category", () => {
  const entries = parseSessionEntries(
    [
      onBranch(focusLine({ category: "ci" }), "a", null),
      onBranch(focusLine({ category: "docs" }), "b", "a"),
      onBranch(
        toolCallLine("1", "bash", { command: "gh pr create --fill" }),
        "c",
        "a",
      ),
      onBranch(
        toolResultLine("1", "bash", "https://github.com/owner/repo/pull/1"),
        "d",
        "c",
      ),
    ].join("\n"),
  );

  assert.deepEqual(findSessionPullRequests(entries), [
    { url: "https://github.com/owner/repo/pull/1", category: "ci" },
  ]);
});

test("an uncategorized pull request takes the first category set below it, not on a sibling branch", () => {
  const entries = parseSessionEntries(
    [
      onBranch(focusLine({ feature: "CI" }), "a", null),
      onBranch(focusLine({ category: "docs" }), "b", "a"),
      onBranch(
        toolCallLine("1", "bash", { command: "gh pr create --fill" }),
        "c",
        "a",
      ),
      onBranch(
        toolResultLine("1", "bash", "https://github.com/owner/repo/pull/1"),
        "d",
        "c",
      ),
      onBranch(focusLine({ category: "ci" }), "e", "d"),
    ].join("\n"),
  );

  assert.deepEqual(findSessionPullRequests(entries), [
    { url: "https://github.com/owner/repo/pull/1", category: "ci" },
  ]);
});
