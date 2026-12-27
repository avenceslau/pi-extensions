import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Forge } from "../shared/config-types.ts";
import { loadConfig } from "../shared/config.ts";
import { findReview, hasTourSection, publishTour } from "./publish.ts";
import { runCommand } from "./run-command.ts";
import { readTour, type Tour } from "./tour-result.ts";
import { createTour, repositoryRoot } from "./tour.ts";

function summarize(tour: Tour): string {
  const steps = tour.steps.map(
    ({ title, stills, hasHighlight }, index) =>
      `${index + 1}. ${title}${hasHighlight ? "" : " (nothing highlighted)"}: ${stills.join(", ")}`,
  );

  const lines = [
    `Recorded a ${tour.seconds} second tour of "${tour.title}".`,
    `Video: ${tour.video}`,
    `Contact sheet: ${tour.contactSheet}`,
    ...steps,
  ];

  if (tour.bloodshotFailure) {
    lines.push(
      `Composed with ffmpeg instead of Bloodshot, without the spotlight or motion: ${tour.bloodshotFailure}`,
    );
  } else {
    lines.push("Composed with Bloodshot.");
  }

  for (const revision of ["before", "after"] as const) {
    const errors = tour.pageErrors[revision];

    const [firstError] = errors;

    if (firstError) {
      lines.push(
        `The page threw ${errors.length} errors on the ${revision} revision, first: ${firstError.split("\n", 1).join()}`,
      );
    }
  }

  return lines.join("\n");
}

async function contactSheetImage(tour: Tour) {
  const jpeg = await runCommand("ffmpeg", [
    "-v",
    "error",
    "-i",
    tour.contactSheet,
    "-vf",
    "scale='min(1800,iw)':-2",
    "-q:v",
    "4",
    "-f",
    "mjpeg",
    "-",
  ]);

  return {
    type: "image" as const,
    data: jpeg.toString("base64"),
    mimeType: "image/jpeg",
  };
}

async function askAndPublish(
  tour: Tour,
  reviewSelector: string | undefined,
  forges: Record<string, Forge>,
  ctx: ExtensionContext,
): Promise<string> {
  if (!ctx.hasUI) {
    return "Not published: publishing needs the user's confirmation, and this session cannot ask for it.";
  }

  const repository = await repositoryRoot(ctx.cwd);
  const review = await findReview(repository, forges, reviewSelector);
  const isReplacing = hasTourSection(review.description);

  const destination =
    review.forge === "github"
      ? `the branch ui-tour/pr-${review.number}`
      : "the project's uploads";

  const stillCount = tour.steps.flatMap(({ stills }) => stills).length;

  const agreed = await ctx.ui.confirm(
    "Publish the UI tour?",
    [
      review.url,
      `Uploads the video and ${stillCount} stills to ${destination}, and ${isReplacing ? "replaces" : "adds"} the "UI tour" section of the description.`,
    ].join("\n"),
  );

  if (!agreed) {
    return "Not published: the user declined.";
  }

  await publishTour(repository, forges, review, tour);

  return `Published to ${review.url}. The review has its own copy, so now delete ${tour.directory} and the plan written for it, unless the plan is committed.`;
}

function planningPrompt(description: string): string {
  return [
    "Record a UI tour of this branch's change with ui_tour.",
    description && `What changed, in the user's words: ${description}`,
    "First load the ui-tour skill. Then read the diff against the base branch, write a brief plan to .ui-tour/<short-name>.plan.json, and run ui_tour with it.",
    "Look at the contact sheet it returns. If a step does not clearly show the change, fix the plan and run it again.",
    "Do not publish it unless I ask.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "ui_tour",
    label: "UI tour",
    description:
      "Record a video walkthrough of a UI change from a plan file: the same steps on the base revision and on the current checkout, playing together, with captions and a spotlight on what changed. Returns the MP4, a still per step and a contact sheet. Runs in a headless browser and never opens a window, takes focus or moves the pointer.",
    promptSnippet: "Record a before/after video walkthrough of a UI change",
    promptGuidelines: [
      "Load the ui-tour skill before writing a plan for ui_tour.",
      "Keep a ui_tour brief: under 10 seconds when possible, never more than 20. Cut steps from the plan and rerun it when it is longer.",
      "After ui_tour, look at the contact sheet and rerun with a better plan if a step does not show the change.",
    ],
    parameters: Type.Object({
      plan: Type.String({
        description: "Path of the plan file, relative to the working directory",
      }),
    }),
    executionMode: "sequential",

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      if (!ctx.isProjectTrusted()) {
        throw new Error(
          "ui_tour runs the project's own start command, so the project must be trusted first",
        );
      }

      const tour = await createTour({
        cwd: ctx.cwd,
        planPath: params.plan.replace(/^@/, ""),
        signal,
        onProgress(message) {
          onUpdate?.({
            content: [{ type: "text", text: message }],
            details: undefined,
          });
        },
      });

      const lines = [summarize(tour)];

      if (tour.publish) {
        lines.push(
          await askAndPublish(
            tour,
            undefined,
            loadConfig(pi).forges ?? {},
            ctx,
          ),
        );
      }

      return {
        content: [
          { type: "text", text: lines.join("\n") },
          await contactSheetImage(tour),
        ],
        details: undefined,
      };
    },
  });

  pi.registerTool({
    name: "ui_tour_publish",
    label: "Publish UI tour",
    description:
      'Upload a recorded UI tour to the branch\'s pull or merge request and add or replace the "UI tour" section of its description. Always asks the user first.',
    promptGuidelines: [
      "Use ui_tour_publish only when the user asks to publish or attach the tour.",
      "After ui_tour_publish says it published, delete that tour's folder and the plan written for it, unless the plan is committed.",
    ],
    parameters: Type.Object({
      directory: Type.String({
        description: "Directory that ui_tour wrote the tour to",
      }),
      review: Type.Optional(
        Type.String({
          description:
            "Pull or merge request number; defaults to the current branch's",
        }),
      ),
    }),
    executionMode: "sequential",

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const tour = await readTour(resolve(ctx.cwd, params.directory));

      const text = await askAndPublish(
        tour,
        params.review,
        loadConfig(pi).forges ?? {},
        ctx,
      );

      return { content: [{ type: "text", text }], details: undefined };
    },
  });

  pi.registerCommand("tour", {
    description:
      "Record a before/after video of this branch's UI change: /tour [plan.json | what changed]",
    handler: async (args, ctx) => {
      const input = args.trim();

      const isPlan =
        input.endsWith(".json") && existsSync(resolve(ctx.cwd, input));

      const message = isPlan
        ? `Run ui_tour with the plan ${input}, look at the contact sheet, and tell me whether each step clearly shows the change.`
        : planningPrompt(input);

      pi.sendUserMessage(
        message,
        ctx.isIdle() ? undefined : { deliverAs: "followUp" },
      );
    },
  });
}
