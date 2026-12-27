import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Static, Type } from "typebox";
import { launchHeadlessBrowser } from "./browser.ts";
import type { CdpConnection } from "./cdp.ts";
import { errorMessage } from "./error-message.ts";
import {
  type EncodedVideo,
  encodeFrames,
  FRAMES_PER_SECOND,
  MS_PER_SECOND,
  type TimedFrame,
} from "./ffmpeg.ts";
import { type Box, Page, type PointerSample } from "./page.ts";
import type { Action, Plan, Revision, Settings, Step } from "./plan.ts";

const FrameSchema = Type.Object({
  data: Type.String(),
  sessionId: Type.Integer(),
  metadata: Type.Object({ timestamp: Type.Number() }),
});

export type Frame = Static<typeof FrameSchema>;

const DEFAULT_SETTLE_MS = 800;
const PAGE_READY_MS = 300;
const FRAME_NUMBER_DIGITS = 6;

export interface PointerFrame {
  frame: number;
  x: number;
  y: number;
}

export interface StepRecording {
  startFrame: number;
  endFrame: number;
  highlight?: Box | undefined;
}

export interface Recording {
  video: string;
  frames: number;
  steps: StepRecording[];
  pointer: PointerFrame[];
  clicks: PointerFrame[];
  errors: string[];
}

interface StepTimes {
  startedAt: number;
  endedAt: number;
  highlight: Box | undefined;
}

export function recordedStep(
  recording: Recording,
  index: number,
): StepRecording {
  const step = recording.steps[index];

  if (!step) {
    throw new Error(`Step ${index + 1} was not recorded`);
  }

  return step;
}

export class Screencast {
  private readonly frames: TimedFrame[] = [];
  private readonly writes: Promise<void>[] = [];
  private writeError: unknown;
  private readonly connection: CdpConnection;
  private readonly directory: string;

  constructor(connection: CdpConnection, directory: string) {
    this.connection = connection;
    this.directory = directory;
  }

  async start(settings: Settings): Promise<void> {
    await mkdir(this.directory, { recursive: true });

    this.connection.on("Page.screencastFrame", FrameSchema, (event) => {
      const { data, sessionId, metadata } = event;

      const file = join(
        this.directory,
        `${String(this.frames.length).padStart(FRAME_NUMBER_DIGITS, "0")}.jpg`,
      );

      this.connection.sendIgnoringErrors("Page.screencastFrameAck", {
        sessionId,
      });
      this.frames.push({ file, time: metadata.timestamp * MS_PER_SECOND });
      this.writes.push(
        writeFile(file, Buffer.from(data, "base64")).catch((cause: unknown) => {
          this.writeError ??= cause;
        }),
      );
    });

    await this.connection.run("Page.startScreencast", {
      format: "jpeg",
      quality: 92,
      maxWidth: settings.viewport.width * 2,
      maxHeight: settings.viewport.height * 2,
    });
  }

  async stop(): Promise<TimedFrame[]> {
    await this.connection.run("Page.stopScreencast");
    await Promise.all(this.writes);

    if (this.writeError) {
      throw new Error(
        `Could not save the recording: ${errorMessage(this.writeError)}`,
        { cause: this.writeError },
      );
    }

    return this.frames.toSorted((left, right) => left.time - right.time);
  }
}

export function clampStep(
  startFrame: number,
  endFrame: number,
  frameCount: number,
): Pick<StepRecording, "startFrame" | "endFrame"> {
  const first = Math.min(startFrame, frameCount - 1);

  return {
    startFrame: first,
    endFrame: Math.max(first + 1, Math.min(endFrame, frameCount)),
  };
}

function runsBeforeFootage(action: Action): boolean {
  return action.goto !== undefined || action.waitFor !== undefined;
}

async function performStep(
  page: Page,
  step: Step,
  revision: Revision,
): Promise<StepTimes> {
  const actions = step.actions.filter(
    ({ only }) => only === undefined || only === revision,
  );

  const firstVisible = actions.findIndex(
    (action) => !runsBeforeFootage(action),
  );

  const setupCount = firstVisible === -1 ? actions.length : firstVisible;

  for (const action of actions.slice(0, setupCount)) {
    await page.perform(action);
  }

  if (setupCount > 0) {
    await sleep(PAGE_READY_MS);
  }

  const startedAt = Date.now();

  for (const action of actions.slice(setupCount)) {
    await page.perform(action);
  }

  await sleep(step.settle ?? DEFAULT_SETTLE_MS);

  const highlight = step.highlight
    ? await page.boxOf(step.highlight)
    : undefined;

  return { startedAt, endedAt: Date.now(), highlight };
}

async function performPlan(
  page: Page,
  plan: Plan,
  revision: Revision,
  signal: AbortSignal | undefined,
): Promise<StepTimes[]> {
  const steps: StepTimes[] = [];

  for (const [index, step] of plan.steps.entries()) {
    signal?.throwIfAborted();

    try {
      steps.push(await performStep(page, step, revision));
    } catch (error) {
      throw new Error(
        `Step ${index + 1} ("${step.title}") failed on the ${revision} revision: ${errorMessage(error)}. If this only exists in one revision, set "only" on the action.`,
        { cause: error },
      );
    }
  }

  return steps;
}

function describeRecording(
  video: string,
  encoded: EncodedVideo,
  steps: StepTimes[],
  page: Page,
): Recording {
  const { frameCount, startTime } = encoded;

  const toFrame = (time: number) =>
    Math.max(
      0,
      Math.round(((time - startTime) * FRAMES_PER_SECOND) / MS_PER_SECOND),
    );

  const toPointerFrame = ({ time, x, y }: PointerSample) => ({
    frame: toFrame(time),
    x,
    y,
  });

  return {
    video,
    frames: frameCount,
    steps: steps.map(({ startedAt, endedAt, highlight }) => ({
      ...clampStep(toFrame(startedAt), toFrame(endedAt), frameCount),
      highlight,
    })),
    pointer: page.pointer.map(toPointerFrame),
    clicks: page.clicks.map(toPointerFrame),
    errors: page.errors,
  };
}

export async function recordRevision(options: {
  revision: Revision;
  plan: Plan;
  settings: Settings;
  browser: string;
  url: string;
  directory: string;
  signal?: AbortSignal | undefined;
}): Promise<Recording> {
  const { revision, plan, settings, directory, signal } = options;

  const browser = await launchHeadlessBrowser(
    options.browser,
    settings.viewport,
  );

  try {
    const page = await Page.open(browser.connection, options.url, settings);
    const framesDirectory = join(directory, `${revision}-frames`);
    const screencast = new Screencast(browser.connection, framesDirectory);

    await screencast.start(settings);

    const steps = await performPlan(page, plan, revision, signal);
    const frames = await screencast.stop();
    const video = join(directory, `${revision}.mp4`);
    const encoded = await encodeFrames(frames, Date.now(), video, signal);

    await rm(framesDirectory, { recursive: true, force: true });

    return describeRecording(video, encoded, steps, page);
  } finally {
    await browser.close();
  }
}
