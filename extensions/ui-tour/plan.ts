import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { type Static, Type } from "typebox";
import { parseJson } from "./parse-json.ts";

export const CONFIG_FILE = ".ui-tour.json";

export type Revision = "before" | "after";

export interface Size {
  width: number;
  height: number;
}

const ThemeSchema = Type.Union([Type.Literal("light"), Type.Literal("dark")]);

export type Theme = Static<typeof ThemeSchema>;

const MockSchema = Type.Object(
  {
    url: Type.String({
      description: "Address pattern; * matches anything, such as */api/user",
    }),
    status: Type.Optional(Type.Integer({ minimum: 200, maximum: 599 })),
    json: Type.Unknown({ description: "Response body" }),
  },
  { additionalProperties: false },
);

export type Mock = Static<typeof MockSchema>;

const SettingsSchema = Type.Object(
  {
    directory: Type.String({
      description: "App directory, relative to the repository root",
    }),
    install: Type.Union([Type.String(), Type.Null()], {
      description:
        "Command that installs dependencies in the base checkout; null skips it",
    }),
    start: Type.String({
      description: "Command that serves the app; {port} is replaced",
    }),
    url: Type.String({
      description: "Address the app is served from; {port} is replaced",
    }),
    viewport: Type.Object(
      {
        width: Type.Integer({ minimum: 320, maximum: 1920, multipleOf: 2 }),
        height: Type.Integer({ minimum: 320, maximum: 1200, multipleOf: 2 }),
      },
      { additionalProperties: false },
    ),
    theme: ThemeSchema,
    storageState: Type.String({
      description:
        "File with signed-in cookies and local storage, in Playwright's storageState format",
    }),
    now: Type.Union([Type.String(), Type.Null()], {
      description: "Time the page's Date reports; null uses the real clock",
    }),
    mocks: Type.Array(MockSchema),
    layout: Type.Union([
      Type.Literal("focus"),
      Type.Literal("side-by-side"),
      Type.Literal("one-after-the-other"),
    ]),
    browser: Type.String({ description: "Path of a headless browser" }),
    output: Type.String({
      description: "Output directory, relative to the repository root",
    }),
    publish: Type.Boolean({
      description: "Offer to add the tour to the review when it is ready",
    }),
  },
  { additionalProperties: false },
);

export type Settings = Omit<
  Static<typeof SettingsSchema>,
  "install" | "storageState" | "browser"
> & {
  install?: string | null;
  storageState?: string;
  browser?: string;
};

const ConfigSchema = Type.Partial(SettingsSchema, {
  additionalProperties: false,
});

type Config = Static<typeof ConfigSchema>;

const ACTION_NAMES = [
  "goto",
  "click",
  "hover",
  "type",
  "select",
  "press",
  "scrollTo",
  "waitFor",
  "waitForGone",
  "expect",
  "wait",
  "theme",
] as const;

const ActionSchema = Type.Object(
  {
    goto: Type.Optional(Type.String()),
    click: Type.Optional(Type.String()),
    hover: Type.Optional(Type.String()),
    type: Type.Optional(Type.String()),
    select: Type.Optional(Type.String()),
    into: Type.Optional(Type.String()),
    press: Type.Optional(Type.String()),
    scrollTo: Type.Optional(Type.String()),
    waitFor: Type.Optional(Type.String()),
    waitForGone: Type.Optional(Type.String()),
    expect: Type.Optional(Type.String()),
    text: Type.Optional(Type.String()),
    wait: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000 })),
    theme: Type.Optional(ThemeSchema),
    only: Type.Optional(
      Type.Union([Type.Literal("before"), Type.Literal("after")]),
    ),
  },
  { additionalProperties: false },
);

export type Action = Static<typeof ActionSchema>;

const StepSchema = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 70 }),
    caption: Type.String({ minLength: 1, maxLength: 220 }),
    highlight: Type.Optional(
      Type.Union([Type.Literal(false), Type.String({ minLength: 1 })]),
    ),
    settle: Type.Optional(Type.Integer({ minimum: 0, maximum: 10_000 })),
    actions: Type.Array(ActionSchema),
  },
  { additionalProperties: false },
);

export type Step = Static<typeof StepSchema>;

const PlanSchema = Type.Object(
  {
    title: Type.String({ minLength: 1, maxLength: 80 }),
    base: Type.Optional(Type.String()),
    settings: Type.Optional(ConfigSchema),
    steps: Type.Array(StepSchema, { minItems: 1, maxItems: 12 }),
  },
  { additionalProperties: false },
);

export type Plan = Static<typeof PlanSchema>;

const DEFAULT_SETTINGS: Settings = {
  directory: ".",
  start: "npm run dev -- --port {port} --strictPort",
  url: "http://localhost:{port}",
  viewport: { width: 1280, height: 800 },
  theme: "light",
  now: "2026-01-15T10:00:00Z",
  mocks: [],
  layout: "focus",
  output: ".ui-tour",
  publish: false,
};

function actionProblem(action: Action): string | undefined {
  const names = ACTION_NAMES.filter((name) => action[name] !== undefined);

  if (names.length !== 1) {
    return `needs exactly one of ${ACTION_NAMES.join(", ")}`;
  }

  const needsInto = names[0] === "type" || names[0] === "select";

  if (needsInto !== (action.into !== undefined)) {
    return needsInto
      ? `"${names[0]}" needs "into" with the field's selector`
      : `"into" only goes with "type" or "select"`;
  }

  if (action.text !== undefined && names[0] !== "expect") {
    return `"text" only goes with "expect"`;
  }

  return undefined;
}

export function parsePlan(text: string, name = "The plan"): Plan {
  const plan = parseJson(PlanSchema, text, name);

  for (const [stepIndex, step] of plan.steps.entries()) {
    for (const [actionIndex, action] of step.actions.entries()) {
      const problem = actionProblem(action);

      if (problem) {
        throw new Error(
          `${name}: step ${stepIndex + 1}, action ${actionIndex + 1} ${problem}`,
        );
      }
    }
  }

  return plan;
}

export async function readPlan(path: string): Promise<Plan> {
  return parsePlan(await readFile(path, "utf8"), basename(path));
}

export async function readSettings(
  repository: string,
  plan: Plan,
): Promise<Settings> {
  let config: Config = {};

  try {
    const text = await readFile(join(repository, CONFIG_FILE), "utf8");
    config = parseJson(ConfigSchema, text, CONFIG_FILE);
  } catch (error) {
    const isMissing =
      error instanceof Error && "code" in error && error.code === "ENOENT";

    if (!isMissing) {
      throw error;
    }
  }

  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    ...config,
    ...plan.settings,
  };

  if (isAbsolute(settings.directory)) {
    throw new Error('"directory" must be relative to the repository root');
  }

  if (settings.storageState) {
    settings.storageState = resolve(repository, settings.storageState);
  }

  return settings;
}
