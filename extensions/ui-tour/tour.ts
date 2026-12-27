import { mkdir, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { renderWithBloodshot } from "./bloodshot.ts";
import { findBrowser } from "./browser.ts";
import { findChangedArea } from "./changes.ts";
import { composeWithFfmpeg } from "./ffmpeg-compose.ts";
import { errorMessage } from "./error-message.ts";
import {
  FRAMES_PER_SECOND,
  readRgbFrame,
  saveContactSheet,
  saveStill,
} from "./ffmpeg.ts";
import {
  type Plan,
  readPlan,
  readSettings,
  type Revision,
  type Settings,
  type Size,
} from "./plan.ts";
import { recordedStep, type Recording, recordRevision } from "./record.ts";
import {
  checkOutCommit,
  installDependencies,
  resolveBase,
  shortCommit,
  startApp,
} from "./revisions.ts";
import { isInstalled, runText } from "./run-command.ts";
import {
  buildTimeline,
  overviewStillFrames,
  type StepHighlight,
  type Timeline,
} from "./timeline.ts";
import { invalidateTour, type Tour, writeTour } from "./tour-result.ts";

export interface TourOptions {
  cwd: string;
  planPath: string;
  signal?: AbortSignal | undefined;
  onProgress(message: string): void;
}

export async function repositoryRoot(cwd: string): Promise<string> {
  return runText("git", ["rev-parse", "--show-toplevel"], { cwd });
}

export async function createTour(options: TourOptions): Promise<Tour> {
  const { cwd, signal, onProgress } = options;
  const planPath = resolve(cwd, options.planPath);
  const repository = await repositoryRoot(cwd);
  const plan = await readPlan(planPath);
  const settings = await readSettings(repository, plan);

  if (!(await isInstalled("ffmpeg"))) {
    throw new Error("ui_tour needs ffmpeg; install it and try again");
  }

  const name = basename(planPath).replace(/(\.plan)?\.json$/, "");
  const directory = join(resolve(repository, settings.output), name);
  const editDirectory = join(directory, "edit");

  const isNew = (await mkdir(directory, { recursive: true })) !== undefined;

  // Never in a directory that was already there: it may hold more than tours.
  if (isNew) {
    await writeFile(join(directory, ".gitignore"), "*\n");
  }

  await mkdir(editDirectory, { recursive: true });
  await invalidateTour(directory);

  const browser = settings.browser ?? (await findBrowser());

  const recordings = await recordBoth({
    repository,
    plan,
    settings,
    browser,
    directory,
    signal,
    onProgress,
  });

  onProgress("Finding what changed");

  const highlights = await findHighlights(plan, settings, recordings);
  const timeline = buildTimeline(plan, settings, recordings, highlights);
  const video = join(directory, "tour.mp4");

  onProgress("Editing the tour");

  const composition = await compose({
    timeline,
    recordings,
    viewport: settings.viewport,
    browser,
    directory: editDirectory,
    output: video,
    signal,
  });

  onProgress("Saving stills");

  const stills = await saveStills(timeline, video, directory);
  const contactSheet = join(directory, "contact-sheet.png");
  await saveContactSheet(stills.flat(), contactSheet);

  const tour: Tour = {
    title: plan.title,
    directory,
    video,
    contactSheet,
    seconds: Math.round(timeline.frames / FRAMES_PER_SECOND),
    steps: plan.steps.map(({ title, caption }, index) => ({
      title,
      caption,
      stills: stills[index] ?? [],
      hasHighlight: highlights[index] !== undefined,
    })),
    ...composition,
    pageErrors: {
      before: recordings.before.errors,
      after: recordings.after.errors,
    },
    publish: settings.publish,
  };

  await writeTour(tour);

  return tour;
}

async function recordBoth(options: {
  repository: string;
  plan: Plan;
  settings: Settings;
  browser: string;
  directory: string;
  signal?: AbortSignal | undefined;
  onProgress(message: string): void;
}): Promise<Record<Revision, Recording>> {
  const { repository, plan, settings, browser, directory, signal, onProgress } =
    options;

  const commit = await resolveBase(repository, plan.base);

  const record = async (
    revision: Revision,
    checkout: string,
  ): Promise<Recording> => {
    onProgress(`Starting the app: ${revision}`);

    const appDirectory = join(checkout, settings.directory);
    const app = await startApp(appDirectory, settings, signal);

    try {
      onProgress(`Recording: ${revision}`);

      return await recordRevision({
        revision,
        plan,
        settings,
        browser,
        url: app.url,
        directory,
        signal,
      });
    } finally {
      await app.stop();
    }
  };

  // The change is recorded first: its checkout is ready, so a broken plan fails quickly.
  const after = await record("after", repository);

  onProgress(`Checking out ${shortCommit(commit)}`);

  const base = await checkOutCommit(repository, commit);

  try {
    await installDependencies(
      join(base.directory, settings.directory),
      settings,
      signal,
    );

    const before = await record("before", base.directory);

    return { before, after };
  } finally {
    await base.remove();
  }
}

async function findHighlights(
  plan: Plan,
  settings: Settings,
  recordings: Record<Revision, Recording>,
): Promise<StepHighlight[]> {
  const highlights: StepHighlight[] = [];

  for (const [index, step] of plan.steps.entries()) {
    if (step.highlight === false) {
      highlights.push(undefined);
      continue;
    }

    const before = recordedStep(recordings.before, index);
    const after = recordedStep(recordings.after, index);

    if (step.highlight) {
      // Where only one revision has the element, the other shows the empty place.
      const either = before.highlight ?? after.highlight;
      highlights.push(
        either && {
          before: before.highlight ?? either,
          after: after.highlight ?? either,
        },
      );
      continue;
    }

    const [beforePixels, afterPixels] = await Promise.all([
      readRgbFrame(
        recordings.before.video,
        before.endFrame - 1,
        settings.viewport,
      ),
      readRgbFrame(
        recordings.after.video,
        after.endFrame - 1,
        settings.viewport,
      ),
    ]);

    const area = findChangedArea(beforePixels, afterPixels, settings.viewport);
    highlights.push(area && { before: area, after: area });
  }

  return highlights;
}

async function compose(options: {
  timeline: Timeline;
  recordings: Record<Revision, Recording>;
  viewport: Size;
  browser: string;
  directory: string;
  output: string;
  signal?: AbortSignal | undefined;
}): Promise<Pick<Tour, "composer" | "bloodshotFailure">> {
  await rm(options.output, { force: true });

  try {
    await renderWithBloodshot(options);

    return { composer: "bloodshot" };
  } catch (error) {
    options.signal?.throwIfAborted();
    await composeWithFfmpeg(options);

    return { composer: "ffmpeg", bloodshotFailure: errorMessage(error) };
  }
}

async function saveStills(
  timeline: Timeline,
  video: string,
  directory: string,
): Promise<string[][]> {
  const stills: string[][] = [];

  for (const [index, scene] of timeline.scenes.entries()) {
    const frames = overviewStillFrames(scene);
    const suffixes = frames.length === 1 ? [""] : ["-before", "-after"];
    const files: string[] = [];

    for (const [position, frame] of frames.entries()) {
      const name = `step-${index + 1}${suffixes[position]}.png`;
      const file = join(directory, name);

      await saveStill(video, frame, file);
      files.push(file);
    }

    stills.push(files);
  }

  return stills;
}
