import type { ToolCall } from "@earendil-works/pi-ai";
import type { FileEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { ENTRY_TYPE, isSessionFocus } from "./focus.ts";

export interface ToolResult {
  toolName: string;
  input: unknown;
  content: readonly { type: string; text?: string }[];
  isError: boolean;
}

interface BranchState {
  category?: string;
  // Pull requests on this branch opened before it had a category.
  uncategorized: readonly SessionPullRequest[];
}

const ROOT_STATE: BranchState = { uncategorized: [] };

export interface SessionPullRequest {
  url: string;
  // The session's category when the pull request was opened, or the first one set after it.
  category?: string;
}

const BashInputSchema = Type.Object({ command: Type.String() });

const PATH_SEGMENT = String.raw`[^\s/"'<>()[\]\x60]+`;
const GITHUB_PULL_REQUEST = String.raw`https?://${PATH_SEGMENT}/(?:${PATH_SEGMENT}/){2}pull/\d+\b`;
const GITLAB_MERGE_REQUEST = String.raw`https?://${PATH_SEGMENT}/(?:${PATH_SEGMENT}/)+-/merge_requests/\d+\b`;

const PULL_REQUEST_URL = new RegExp(
  `${GITHUB_PULL_REQUEST}|${GITLAB_MERGE_REQUEST}`,
  "g",
);

const WHOLE_PULL_REQUEST_URL = new RegExp(
  `^(?:${GITHUB_PULL_REQUEST}|${GITLAB_MERGE_REQUEST})$`,
);

const REVIEW_SUBCOMMAND = /\b(?:gh\s+pr|glab\s+mr)\s+([\w-]+)/g;
const STACK_SUBMIT_COMMAND = /\bshirei\s+stack\s+submit\b/;
// Output cut to a number of characters can end in a URL missing digits of its number.

const CHARACTER_CUT_COMMAND = /\|\s*(?:cut|head|tail)\s+-c/;

// Raw session file text that may hold a created pull request, so most files are never parsed.
export const PULL_REQUEST_CREATION_HINT =
  /shirei_pr_create|gh\s+pr\s+create|glab\s+mr\s+create|shirei\s+stack\s+submit/;

// The match stops at the number, which drops suffixes such as /files, query strings, and fragments.
export function findPullRequestUrls(text: string): string[] {
  const urls = Array.from(text.matchAll(PULL_REQUEST_URL), ([url]) =>
    url.replace(/^http:/, "https:"),
  );

  return [...new Set(urls)];
}

// gh and glab print the new review's URL on a line of its own. gh prints an existing one the same way after
// "already exists:", which a pipe can hide from the exit status.
function findPrintedReviewUrls(lines: string[]): string[] {
  return lines.flatMap((line, index) => {
    if (
      !WHOLE_PULL_REQUEST_URL.test(line.trim()) ||
      lines[index - 1]?.trimEnd().endsWith("already exists:")
    ) {
      return [];
    }

    return findPullRequestUrls(line);
  });
}

// A URL printed by a command that also views or lists reviews, or that runs create only when another command
// fails, may belong to an existing review.
function runsOnlyReviewCreation(command: string): boolean {
  const subcommands = Array.from(
    command.matchAll(REVIEW_SUBCOMMAND),
    ([, subcommand]) => subcommand,
  );

  return (
    subcommands.length > 0 &&
    subcommands.every((subcommand) => subcommand === "create") &&
    !command.includes("||")
  );
}

// Only output that reports a new review counts; URLs that a command merely lists or views do not.
export function findCreatedPullRequestUrls(toolResult: ToolResult): string[] {
  if (toolResult.isError) {
    return [];
  }

  const text = toolResult.content.map((part) => part.text ?? "").join("\n");
  const lines = text.split("\n");

  if (toolResult.toolName === "shirei_pr_create") {
    return findPullRequestUrls(
      lines.filter((line) => line.startsWith("created ")).join("\n"),
    );
  }

  if (toolResult.toolName !== "bash") {
    return [];
  }

  const command = Value.Check(BashInputSchema, toolResult.input)
    ? toolResult.input.command
    : "";

  if (CHARACTER_CUT_COMMAND.test(command)) {
    return [];
  }

  const urls: string[] = [];

  if (STACK_SUBMIT_COMMAND.test(command)) {
    const submitted = lines.filter((line) => line.startsWith("submitted "));
    urls.push(...findPullRequestUrls(submitted.join("\n")));
  }

  if (runsOnlyReviewCreation(command)) {
    urls.push(...findPrintedReviewUrls(lines));
  }

  return [...new Set(urls)];
}

// Each entry sees the focus of its own branch of the session tree, so a pull request opened after returning to an
// earlier entry takes that entry's category, not one set on a branch left behind.
export function findSessionPullRequests(
  entries: readonly FileEntry[],
): SessionPullRequest[] {
  const toolInputs = new Map<string, unknown>();
  const pullRequests = new Map<string, SessionPullRequest>();
  const branchStates = new Map<string, BranchState>();
  let previousState = ROOT_STATE;

  const stateAfter = (
    entry: SessionEntry,
    parentState: BranchState,
  ): BranchState => {
    if (
      entry.type === "custom" &&
      entry.customType === ENTRY_TYPE &&
      isSessionFocus(entry.data)
    ) {
      const category = entry.data.category || undefined;

      if (!category) {
        return { uncategorized: parentState.uncategorized };
      }

      for (const pullRequest of parentState.uncategorized) {
        pullRequest.category ??= category;
      }

      return { category, uncategorized: [] };
    }

    if (entry.type !== "message") {
      return parentState;
    }

    const message = entry.message;

    if (message.role === "assistant") {
      const toolCalls = message.content.filter(
        (part): part is ToolCall => part.type === "toolCall",
      );

      for (const toolCall of toolCalls) {
        toolInputs.set(toolCall.id, toolCall.arguments);
      }

      return parentState;
    }

    if (message.role !== "toolResult") {
      return parentState;
    }

    const urls = findCreatedPullRequestUrls({
      ...message,
      input: toolInputs.get(message.toolCallId),
    });

    const openedPullRequests = urls
      .filter((url) => !pullRequests.has(url))
      .map((url): SessionPullRequest => ({
        url,
        category: parentState.category,
      }));

    for (const pullRequest of openedPullRequests) {
      pullRequests.set(pullRequest.url, pullRequest);
    }

    if (parentState.category || openedPullRequests.length === 0) {
      return parentState;
    }

    return {
      uncategorized: [...parentState.uncategorized, ...openedPullRequests],
    };
  };

  for (const entry of entries) {
    if (entry.type === "session") {
      continue;
    }

    // Entries written before sessions became trees have no parent id and follow each other.
    const parentState =
      entry.parentId === undefined
        ? previousState
        : (branchStates.get(entry.parentId ?? "") ?? ROOT_STATE);

    previousState = stateAfter(entry, parentState);
    branchStates.set(entry.id, previousState);
  }

  return [...pullRequests.values()];
}
