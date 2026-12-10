import type { ToolCall } from "@earendil-works/pi-ai";
import type { FileEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { ENTRY_TYPE, isSessionFocus } from "./focus.ts";

export interface ToolResult {
  toolName: string;
  input: unknown;
  content: readonly { type: string; text?: string }[];
  isError: boolean;
}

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

const CREATE_COMMAND = /\b(?:gh\s+pr\s+create|glab\s+mr\s+create)\b/;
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
    const urls = findPullRequestUrls(line);
    const isWholeLine = urls.length === 1 && urls[0] === line.trim();

    if (
      !isWholeLine ||
      lines[index - 1]?.trimEnd().endsWith("already exists:")
    ) {
      return [];
    }

    return urls;
  });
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

  if (CREATE_COMMAND.test(command)) {
    urls.push(...findPrintedReviewUrls(lines));
  }

  return [...new Set(urls)];
}

export function findSessionPullRequests(
  entries: readonly FileEntry[],
): SessionPullRequest[] {
  const toolInputs = new Map<string, unknown>();
  const pullRequests = new Map<string, SessionPullRequest>();
  let uncategorized: SessionPullRequest[] = [];
  let category: string | undefined;

  for (const entry of entries) {
    if (
      entry.type === "custom" &&
      entry.customType === ENTRY_TYPE &&
      isSessionFocus(entry.data)
    ) {
      category = entry.data.category || undefined;

      if (category) {
        uncategorized.forEach((pullRequest) => {
          pullRequest.category = category;
        });
        uncategorized = [];
      }

      continue;
    }

    if (entry.type !== "message") {
      continue;
    }

    const message = entry.message;

    if (message.role === "assistant") {
      const toolCalls = message.content.filter(
        (part): part is ToolCall => part.type === "toolCall",
      );

      for (const toolCall of toolCalls) {
        toolInputs.set(toolCall.id, toolCall.arguments);
      }

      continue;
    }

    if (message.role !== "toolResult") {
      continue;
    }

    const urls = findCreatedPullRequestUrls({
      ...message,
      input: toolInputs.get(message.toolCallId),
    });

    const openedPullRequests = urls
      .filter((url) => !pullRequests.has(url))
      .map((url): SessionPullRequest => ({ url, category }));

    for (const pullRequest of openedPullRequests) {
      pullRequests.set(pullRequest.url, pullRequest);
    }

    if (!category) {
      uncategorized.push(...openedPullRequests);
    }
  }

  return [...pullRequests.values()];
}
