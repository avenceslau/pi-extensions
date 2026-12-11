import { readFile } from "node:fs/promises";
import type { Api, Model, Tool } from "@earendil-works/pi-ai";
import {
  type ExtensionContext,
  type FileEntry,
  parseSessionEntries,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { addPullRequestCategories, readPullRequestCategories } from "./file.ts";
import {
  CATEGORY_GUIDANCE,
  CategorySchema,
  describe,
  focusFromEntry,
  MAX_MESSAGE_CHARACTERS,
  toCategoryName,
} from "../focus.ts";
import {
  findSessionPullRequests,
  PULL_REQUEST_CREATION_HINT,
  type SessionPullRequest,
} from "./pull-requests.ts";
import { requestToolCall } from "../side-model.ts";

export interface SessionToCategorize {
  focusLabels: string[];
  firstMessage: string;
  pullRequestUrls: string[];
}

export interface SessionFile {
  path: string;
  created: Date;
  firstMessage: string;
}

export type CategorizeSession = (
  session: SessionToCategorize,
  categories: readonly string[],
) => Promise<string | undefined>;

export interface BackfillSummary {
  sessionsWithPullRequests: number;
  categorized: number;
  pullRequestsLeftUncategorized: number;
  failedSessions: number;
  lastError?: string;
  addedCategories: string[];
}

const MAX_FOCUS_LABELS = 20;
const CATEGORIZE_TIMEOUT_MS = 30_000;

const SetCategorySchema = Type.Object({
  category: CategorySchema,
});

const SET_CATEGORY_TOOL: Tool = {
  name: "set_category",
  description: "Set the category of the work done in a coding agent session.",
  parameters: SetCategorySchema,
};

const CATEGORIZE_SYSTEM_PROMPT = [
  "You categorize a past coding agent session that opened pull requests.",
  `You receive the existing categories, the session's focus labels, its first user message, and the pull requests it opened. Always answer by calling ${SET_CATEGORY_TOOL.name}.`,
  CATEGORY_GUIDANCE,
].join("\n");

export async function requestSessionCategory(
  ctx: ExtensionContext,
  model: Model<Api>,
  session: SessionToCategorize,
  categories: readonly string[],
): Promise<string | undefined> {
  const prompt = [
    `Existing categories: ${categories.join(", ") || "none yet"}`,
    "",
    "Focus labels:",
    ...session.focusLabels.map((label) => `- ${label}`),
    "",
    "First user message:",
    session.firstMessage.slice(0, MAX_MESSAGE_CHARACTERS),
    "",
    "Pull requests opened:",
    ...session.pullRequestUrls,
  ].join("\n");

  const answer = await requestToolCall(ctx, model, {
    systemPrompt: CATEGORIZE_SYSTEM_PROMPT,
    prompt,
    tool: SET_CATEGORY_TOOL,
    signal: AbortSignal.timeout(CATEGORIZE_TIMEOUT_MS),
  });

  return Value.Check(SetCategorySchema, answer) ? answer.category : undefined;
}

function focusLabels(entries: readonly FileEntry[]): string[] {
  const labels = entries.flatMap((entry) => {
    const focus = focusFromEntry(entry);

    return focus ? [describe(focus)] : [];
  });

  return [...new Set(labels)].slice(-MAX_FOCUS_LABELS);
}

export async function backfillPullRequestCategories(options: {
  filePath: string;
  sessions: readonly SessionFile[];
  categorize: CategorizeSession;
  onProgress?: (scanned: number, total: number) => void;
}): Promise<BackfillSummary> {
  const file = await readPullRequestCategories(options.filePath);
  const recordedUrls = new Set(Object.keys(file.pullRequests));
  let knownCategories = file.categories;
  const addedCategories = new Set<string>();

  const summary: BackfillSummary = {
    sessionsWithPullRequests: 0,
    categorized: 0,
    pullRequestsLeftUncategorized: 0,
    failedSessions: 0,
    addedCategories: [],
  };

  const categorizeSession = async (
    session: { firstMessage: string },
    entries: readonly FileEntry[],
    pullRequests: readonly SessionPullRequest[],
  ): Promise<string | undefined> => {
    const category = await options.categorize(
      {
        focusLabels: focusLabels(entries),
        firstMessage: session.firstMessage,
        pullRequestUrls: pullRequests.map((pullRequest) => pullRequest.url),
      },
      knownCategories,
    );

    return toCategoryName(category ?? "") || undefined;
  };

  const backfillSession = async (session: SessionFile) => {
    const content = await readFile(session.path, "utf8");

    if (!PULL_REQUEST_CREATION_HINT.test(content)) {
      return;
    }

    const entries = parseSessionEntries(content);

    const pullRequests = findSessionPullRequests(entries).filter(
      (pullRequest) => !recordedUrls.has(pullRequest.url),
    );

    if (pullRequests.length === 0) {
      return;
    }

    summary.sessionsWithPullRequests += 1;
    pullRequests.forEach((pullRequest) => recordedUrls.add(pullRequest.url));

    let sessionCategory: string | undefined;
    let categorizeError: unknown;

    if (pullRequests.some((pullRequest) => !pullRequest.category)) {
      try {
        sessionCategory = await categorizeSession(
          session,
          entries,
          pullRequests,
        );
      } catch (error) {
        categorizeError = error;
      }
    }

    const categoryByUrl = new Map<string, string>();

    for (const pullRequest of pullRequests) {
      const category = pullRequest.category ?? sessionCategory;

      if (category) {
        categoryByUrl.set(pullRequest.url, category);
      }
    }

    const merge = await addPullRequestCategories(options.filePath, {
      categories: [],
      categoryByUrl,
    });

    knownCategories = merge.categories;
    merge.added.forEach((category) => addedCategories.add(category));
    summary.categorized += merge.added.size;
    summary.pullRequestsLeftUncategorized +=
      pullRequests.length - categoryByUrl.size;

    // Thrown only now, so categories the session already had are saved when the model request fails.
    if (categorizeError) {
      throw categorizeError;
    }
  };

  // Oldest first, so a pull request goes to the session that opened it rather than a later fork, which copies its
  // parent's history, or a later session that resubmitted its stack.
  const sessions = [...options.sessions].sort(
    (left, right) => left.created.getTime() - right.created.getTime(),
  );

  // One session at a time, so each categorization sees the categories chosen for the sessions before it.
  for (const [index, session] of sessions.entries()) {
    try {
      await backfillSession(session);
    } catch (error) {
      summary.failedSessions += 1;
      summary.lastError =
        error instanceof Error ? error.message : String(error);
    }

    options.onProgress?.(index + 1, sessions.length);
  }

  summary.addedCategories = [...addedCategories].sort();

  return summary;
}
