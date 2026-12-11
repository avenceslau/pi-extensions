import { basename } from "node:path";
import type { Api, Model, Tool } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionContext,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { loadConfig } from "../shared/config.ts";
import {
  backfillPullRequestCategories,
  type BackfillSummary,
  requestSessionCategory,
} from "./pr-categories/backfill.ts";
import {
  addPullRequestCategories,
  readPullRequestCategories,
  resolveCategoriesFilePath,
} from "./pr-categories/file.ts";
import {
  CATEGORY_GUIDANCE,
  CategorySchema,
  describe,
  ENTRY_TYPE,
  focusFromEntry,
  isSessionFocus,
  MAX_MESSAGE_CHARACTERS,
  type SessionFocus,
  toCategoryName,
} from "./focus.ts";
import { requestToolCall } from "./side-model.ts";
import {
  findCreatedPullRequestUrls,
  findSessionPullRequests,
} from "./pr-categories/pull-requests.ts";

type FocusBackend = "pi" | "rex";

interface FocusDisplay {
  title: string;
  widget?: string;
}

const SUBCOMMANDS = ["feature", "task", "category", "clear", "backfill-prs"];

const LABEL_TIMEOUT_MS = 30_000;

const SET_FOCUS_TOOL: Tool = {
  name: "set_focus",
  description:
    "Set the configured focus display as 'Working on <feature> | Doing <task>'.",
  parameters: Type.Object({
    feature: Type.String({
      description: "The overall feature or goal of the session, 2 to 6 words",
    }),
    task: Type.String({
      description:
        "What the agent is about to do for the newest message, 2 to 6 words",
    }),
    category: CategorySchema,
  }),
};

const LABEL_SYSTEM_PROMPT = [
  "You label a coding agent session for its configured focus display.",
  `You receive the current label and the user's newest message to the agent. Always answer by calling ${SET_FOCUS_TOOL.name}.`,
  "feature: the overall feature or goal of the session. Keep the current feature unless the message clearly starts a different one.",
  "task: what the agent is about to do for this message, starting with a verb ending in -ing, such as 'Writing unit tests'.",
  `${CATEGORY_GUIDANCE} Keep the current category unless the message clearly changes the kind of work.`,
  `If the message adds nothing new, such as 'yes' or 'continue', call ${SET_FOCUS_TOOL.name} with the current values.`,
].join("\n");

const USAGE =
  "Usage: /focus feature <text> | task <text> | category <name> | clear | backfill-prs";

export function buildFocusDisplay(
  backend: FocusBackend,
  cwd: string,
  focus: SessionFocus,
): FocusDisplay {
  const directory = basename(cwd) || cwd;
  const hasFocus = Boolean(focus.feature || focus.task);
  const display: FocusDisplay = { title: directory };

  if (!hasFocus) {
    return display;
  }

  const description = describe(focus);

  if (backend === "rex") {
    display.title = `${directory} · ${description}`;
  } else {
    display.widget = description;
  }

  return display;
}

async function requestLabel(
  ctx: ExtensionContext,
  model: Model<Api>,
  currentFocus: SessionFocus,
  categories: readonly string[],
  message: string,
  signal: AbortSignal,
): Promise<SessionFocus | undefined> {
  const prompt = [
    `Current label: ${describe(currentFocus)}`,
    `Current category: ${currentFocus.category || "none"}`,
    `Existing categories: ${categories.join(", ") || "none yet"}`,
    "",
    "Newest user message:",
    message.slice(0, MAX_MESSAGE_CHARACTERS),
  ].join("\n");

  const label = await requestToolCall(ctx, model, {
    systemPrompt: LABEL_SYSTEM_PROMPT,
    prompt,
    tool: SET_FOCUS_TOOL,
    signal,
  });

  return isSessionFocus(label) ? label : undefined;
}

function parseFocusChange(
  subcommand: string,
  text: string,
): SessionFocus | undefined {
  if (
    subcommand === "feature" ||
    subcommand === "task" ||
    subcommand === "category"
  ) {
    return { [subcommand]: text };
  }

  if (subcommand === "clear") {
    return {
      feature: "",
      task: "",
      category: "",
    };
  }

  return undefined;
}

function describeBackfill(summary: BackfillSummary): string {
  const lines = [
    `Categorized ${summary.categorized} pull requests from ${summary.sessionsWithPullRequests} sessions.`,
    `Categories: ${summary.addedCategories.join(", ") || "none"}`,
  ];

  if (summary.pullRequestsLeftUncategorized > 0) {
    lines.push(
      `${summary.pullRequestsLeftUncategorized} pull requests got no category.`,
    );
  }

  if (summary.failedSessions > 0) {
    lines.push(
      `${summary.failedSessions} sessions failed, last with: ${summary.lastError}`,
    );
  }

  return lines.join("\n");
}

export default function (pi: ExtensionAPI) {
  let focus: SessionFocus = {};
  let backend: FocusBackend = "pi";
  // Looked up on the first message of each session; null when no model is configured or it is unavailable.
  let labelModel: Model<Api> | null | undefined;
  let labelRequest: AbortController | undefined;
  let categoriesFilePath = resolveCategoriesFilePath(undefined);
  let pullRequestsAwaitingCategory: string[] = [];
  // Categorized pull requests not yet in the file; a failed write leaves them here for the next one.
  const unsavedPullRequests = new Map<string, string>();
  let savingCategories = Promise.resolve();

  const showFocus = (ctx: ExtensionContext) => {
    if (!ctx.hasUI) {
      return;
    }

    const display = buildFocusDisplay(backend, ctx.cwd, focus);
    ctx.ui.setTitle(display.title);

    if (!display.widget) {
      ctx.ui.setWidget(ENTRY_TYPE, undefined);

      return;
    }

    const widget = display.widget;
    ctx.ui.setWidget(
      ENTRY_TYPE,
      (_tui, theme) => ({
        render(width: number) {
          return [truncateToWidth(theme.fg("accent", widget), width)];
        },
        invalidate() {},
      }),
      { placement: "belowEditor" },
    );
  };

  const saveCategories = (ctx: ExtensionContext, categories: string[]) => {
    const pullRequests = new Map(unsavedPullRequests);
    const filePath = categoriesFilePath;

    savingCategories = savingCategories.then(async () => {
      try {
        await addPullRequestCategories(filePath, {
          categories,
          categoryByUrl: pullRequests,
        });
      } catch (error) {
        ctx.ui.notify(
          `session-focus: ${error instanceof Error ? error.message : String(error)}`,
          "warning",
        );

        return;
      }

      for (const url of pullRequests.keys()) {
        unsavedPullRequests.delete(url);
      }
    });
  };

  const recordCategory = (ctx: ExtensionContext) => {
    const category = focus.category;

    if (!category) {
      return;
    }

    for (const url of pullRequestsAwaitingCategory) {
      unsavedPullRequests.set(url, category);
    }

    pullRequestsAwaitingCategory = [];
    saveCategories(ctx, [category]);
  };

  const updateFocus = (
    ctx: ExtensionContext,
    change: SessionFocus,
  ): SessionFocus => {
    const previousCategory = focus.category;
    focus = {
      feature: (change.feature ?? focus.feature)?.trim(),
      task: (change.task ?? focus.task)?.trim(),
      category:
        change.category === undefined
          ? focus.category
          : toCategoryName(change.category),
    };
    showFocus(ctx);

    if (
      focus.category !== previousCategory ||
      pullRequestsAwaitingCategory.length > 0
    ) {
      recordCategory(ctx);
    }

    return focus;
  };

  // Rebuilt from the session file so pull requests opened before a restart still get a category.
  const recordSessionPullRequests = (ctx: ExtensionContext) => {
    const pullRequests = findSessionPullRequests(
      ctx.sessionManager.getEntries(),
    );

    pullRequestsAwaitingCategory = [];

    for (const pullRequest of pullRequests) {
      const category = pullRequest.category ?? focus.category;

      if (category) {
        unsavedPullRequests.set(pullRequest.url, category);
      } else {
        pullRequestsAwaitingCategory.push(pullRequest.url);
      }
    }

    if (unsavedPullRequests.size > 0 || focus.category) {
      saveCategories(ctx, focus.category ? [focus.category] : []);
    }
  };

  const restoreFocus = (ctx: ExtensionContext) => {
    focus = {};

    for (const entry of ctx.sessionManager.getBranch()) {
      focus = focusFromEntry(entry) ?? focus;
    }

    showFocus(ctx);
  };

  const labelFromMessage = async (
    ctx: ExtensionContext,
    model: Model<Api>,
    message: string,
  ) => {
    labelRequest?.abort();
    const request = new AbortController();
    labelRequest = request;

    let label: SessionFocus | undefined;

    // An unreadable categories file only costs the model the list of existing categories.
    const categories = await readPullRequestCategories(categoriesFilePath).then(
      (file) => file.categories,
      (error: Error) => {
        ctx.ui.notify(`session-focus: ${error.message}`, "warning");

        return [];
      },
    );

    try {
      label = await requestLabel(
        ctx,
        model,
        focus,
        categories,
        message,
        AbortSignal.any([
          request.signal,
          AbortSignal.timeout(LABEL_TIMEOUT_MS),
        ]),
      );
    } catch (error) {
      if (!request.signal.aborted) {
        ctx.ui.notify(
          `session-focus: ${error instanceof Error ? error.message : String(error)}`,
          "warning",
        );
      }

      return;
    }

    if (request.signal.aborted || !label) {
      return;
    }

    pi.appendEntry(ENTRY_TYPE, updateFocus(ctx, label));
  };

  // Without a configured model, the label only changes through /focus, so no message goes to the session's model.
  const findLabelModel = (ctx: ExtensionContext): Model<Api> | null => {
    const modelRef = loadConfig(pi).models?.extensions?.["session-focus"];
    const separator = modelRef?.indexOf("/") ?? -1;

    if (!modelRef || separator <= 0) {
      return null;
    }

    const model = ctx.modelRegistry.find(
      modelRef.slice(0, separator),
      modelRef.slice(separator + 1),
    );

    if (!model) {
      ctx.ui.notify(`session-focus: ${modelRef} is not available`, "warning");
    }

    return model ?? null;
  };

  const backfill = async (ctx: ExtensionContext) => {
    labelModel ??= findLabelModel(ctx);
    const model = labelModel;

    if (!model) {
      ctx.ui.notify(
        'session-focus: backfill-prs needs a model at models.extensions["session-focus"]',
        "error",
      );

      return;
    }

    ctx.ui.notify("Scanning Pi sessions for pull requests they opened", "info");

    // Sessions live under Pi's default directory unless a session directory is configured, which holds this one.
    const sessionsByPath = new Map(
      [
        ...(await SessionManager.listAll()),
        ...(await SessionManager.listAll(ctx.sessionManager.getSessionDir())),
      ].map((session) => [session.path, session]),
    );

    try {
      const summary = await backfillPullRequestCategories({
        filePath: categoriesFilePath,
        sessions: [...sessionsByPath.values()],
        categorize: (session, categories) =>
          requestSessionCategory(ctx, model, session, categories),
        onProgress: (scanned, total) => {
          ctx.ui.setStatus(
            ENTRY_TYPE,
            `Backfilling pull request categories: ${scanned}/${total} sessions`,
          );
        },
      });

      ctx.ui.notify(describeBackfill(summary), "info");
    } finally {
      ctx.ui.setStatus(ENTRY_TYPE, undefined);
    }
  };

  pi.on("session_start", async (_event, ctx) => {
    labelModel = undefined;
    const config = loadConfig(pi).sessionFocus;
    backend = config?.backend ?? "pi";
    categoriesFilePath = resolveCategoriesFilePath(config?.prCategoriesFile);
    restoreFocus(ctx);
    recordSessionPullRequests(ctx);
  });
  // Pi writes its default terminal title in the same tick that resources_discover and
  // session_info_changed finish, so the focus title is set again on the next tick.
  pi.on("resources_discover", async (_event, ctx) => {
    setTimeout(() => showFocus(ctx), 0);
  });
  pi.on("session_info_changed", async (_event, ctx) => {
    setTimeout(() => showFocus(ctx), 0);
  });
  pi.on("session_tree", async (_event, ctx) => {
    labelRequest?.abort();
    restoreFocus(ctx);
  });
  pi.on("session_shutdown", async () => {
    labelRequest?.abort();
    await savingCategories;
  });

  pi.on("tool_result", (event, ctx) => {
    const urls = findCreatedPullRequestUrls(event);

    if (urls.length === 0) {
      return;
    }

    pullRequestsAwaitingCategory.push(...urls);
    recordCategory(ctx);
  });

  // Labeling runs in the background so the user's message is not held up waiting for the side model.
  pi.on("input", (event, ctx) => {
    if (event.source === "extension") {
      return;
    }

    labelModel ??= findLabelModel(ctx);

    if (labelModel) {
      void labelFromMessage(ctx, labelModel, event.text);
    }
  });

  pi.registerCommand("focus", {
    description:
      "Set what the session is about, or categorize the pull requests past sessions opened: /focus feature <text> | task <text> | category <name> | clear | backfill-prs",
    getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
      const matchingSubcommands = SUBCOMMANDS.filter((name) =>
        name.startsWith(prefix),
      ).map((name) => ({
        value: name,
        label: name,
      }));

      return matchingSubcommands.length > 0 ? matchingSubcommands : null;
    },
    handler: async (args, ctx) => {
      const [, subcommand = "", text = ""] =
        args.trim().match(/^(\S*)\s*([\s\S]*)$/) ?? [];

      if (subcommand === "backfill-prs") {
        await backfill(ctx);

        return;
      }

      if (subcommand === "") {
        const category = focus.category ? ` [${focus.category}]` : "";
        ctx.ui.notify(`${describe(focus)}${category}`, "info");

        return;
      }

      const change = parseFocusChange(subcommand, text);

      if (!change) {
        ctx.ui.notify(USAGE, "error");

        return;
      }

      labelRequest?.abort();
      pi.appendEntry(ENTRY_TYPE, updateFocus(ctx, change));
    },
  });
}
