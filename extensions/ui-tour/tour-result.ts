import { lstat, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { type Static, Type } from "typebox";
import { parseJson } from "./parse-json.ts";

const RESULT_FILE = "tour-result.json";
const VIDEO_NAME = /^tour\.mp4$/;
const STILL_NAME = /^step-\d+(-before|-after)?\.png$/;
const CONTACT_SHEET_NAME = /^contact-sheet\.png$/;

const TourSchema = Type.Object({
  title: Type.String(),
  directory: Type.String(),
  video: Type.String(),
  contactSheet: Type.String(),
  seconds: Type.Number(),
  steps: Type.Array(
    Type.Object({
      title: Type.String(),
      caption: Type.String(),
      stills: Type.Array(Type.String()),
      hasHighlight: Type.Boolean(),
    }),
  ),
  composer: Type.Union([Type.Literal("bloodshot"), Type.Literal("ffmpeg")]),
  bloodshotFailure: Type.Optional(Type.String()),
  pageErrors: Type.Object({
    before: Type.Array(Type.String()),
    after: Type.Array(Type.String()),
  }),
  publish: Type.Boolean(),
});

export type Tour = Static<typeof TourSchema>;

/** Saves what a tour consists of, with bare file names, so it can only name its own files. */
export async function writeTour(tour: Tour): Promise<void> {
  const saved: Tour = {
    ...tour,
    video: basename(tour.video),
    contactSheet: basename(tour.contactSheet),
    steps: tour.steps.map((step) => ({
      ...step,
      stills: step.stills.map((still) => basename(still)),
    })),
  };

  await writeFile(
    join(tour.directory, RESULT_FILE),
    `${JSON.stringify(saved, null, 2)}\n`,
  );
}

export async function invalidateTour(directory: string): Promise<void> {
  await rm(join(directory, RESULT_FILE), { force: true });
}

export async function readTour(directory: string): Promise<Tour> {
  const text = await readFile(join(directory, RESULT_FILE), "utf8");
  const saved = parseJson(TourSchema, text, RESULT_FILE);

  const ownFile = async (name: string, expected: RegExp): Promise<string> => {
    const path = join(directory, name);
    const isOwn = expected.test(name) && (await lstat(path)).isFile();

    if (!isOwn) {
      throw new Error(
        `${RESULT_FILE} names a file that is not part of the tour`,
      );
    }

    return path;
  };

  return {
    ...saved,
    directory,
    video: await ownFile(saved.video, VIDEO_NAME),
    contactSheet: await ownFile(saved.contactSheet, CONTACT_SHEET_NAME),
    steps: await Promise.all(
      saved.steps.map(async (step) => ({
        ...step,
        stills: await Promise.all(
          step.stills.map((still) => ownFile(still, STILL_NAME)),
        ),
      })),
    ),
  };
}
