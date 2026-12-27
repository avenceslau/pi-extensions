import { rm, writeFile } from "node:fs/promises";
import { COLORS } from "./appearance.ts";
import type { Size } from "./plan.ts";
import { runCommand } from "./run-command.ts";

export const FRAMES_PER_SECOND = 60;
export const MS_PER_SECOND = 1000;

const SHORTEST_FRAME_SECONDS = 0.001;
const CONTACT_SHEET_COLUMNS = 2;

/** Marks a movie as BT.709, so players and Bloodshot read its colors alike. */
export const BT709_FLAGS = [
  "-pix_fmt",
  "yuv420p",
  "-color_range",
  "tv",
  "-colorspace",
  "bt709",
  "-color_primaries",
  "bt709",
  "-color_trc",
  "bt709",
];

export interface TimedFrame {
  file: string;
  time: number;
}

/** A line that names a file in an ffconcat list, where a quote ends the quoted part. */
export function concatFileLine(path: string): string {
  return `file '${path.replaceAll("'", String.raw`'\''`)}'`;
}

export interface EncodedVideo {
  frameCount: number;
  startTime: number;
}

export async function encodeFrames(
  frames: TimedFrame[],
  endTime: number,
  output: string,
  signal?: AbortSignal,
): Promise<EncodedVideo> {
  const [firstFrame] = frames;

  if (!firstFrame) {
    throw new Error("The browser rendered no frames");
  }

  const lines = ["ffconcat version 1.0"];

  for (const [index, { file, time }] of frames.entries()) {
    const nextTime = frames[index + 1]?.time ?? endTime;

    const seconds = Math.max(
      SHORTEST_FRAME_SECONDS,
      (nextTime - time) / MS_PER_SECOND,
    );

    lines.push(
      concatFileLine(file),
      // Image files default to 25 fps, which would round every duration to 40 ms.
      "option framerate 1000",
      `duration ${seconds.toFixed(3)}`,
    );
  }

  const framesList = `${output}.ffconcat`;
  await writeFile(framesList, `${lines.join("\n")}\n`);

  const frameCount = Math.max(
    1,
    Math.round(
      ((endTime - firstFrame.time) * FRAMES_PER_SECOND) / MS_PER_SECOND,
    ),
  );

  await runCommand(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      framesList,
      "-vf",
      // A page at rest sends no frames, so the last one repeats up to the full length.
      // That comes first, because fps drops a frame that nothing follows.
      `tpad=stop_mode=clone:stop=-1,fps=${FRAMES_PER_SECOND},scale=out_color_matrix=bt709:out_range=tv`,
      "-frames:v",
      String(frameCount),
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-threads",
      "4",
      "-crf",
      "12",
      // Frequent keyframes keep seeking to a step cheap.
      "-g",
      "30",
      ...BT709_FLAGS,
      output,
    ],
    { signal },
  );
  await rm(framesList);

  return { frameCount, startTime: firstFrame.time };
}

/** Hardware encoders produce files several times larger than an upload needs. */
export async function compressForUpload(
  input: string,
  output: string,
  signal?: AbortSignal,
): Promise<void> {
  await runCommand(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      "-i",
      input,
      "-c:v",
      "libx264",
      "-preset",
      "fast",
      "-crf",
      "18",
      ...BT709_FLAGS,
      "-movflags",
      "+faststart",
      output,
    ],
    { signal },
  );
}

export async function readRgbFrame(
  video: string,
  frame: number,
  size: Size,
): Promise<Buffer> {
  return runCommand("ffmpeg", [
    "-v",
    "error",
    "-ss",
    String(frame / FRAMES_PER_SECOND),
    "-i",
    video,
    "-frames:v",
    "1",
    "-vf",
    `scale=${size.width}:${size.height}:flags=area,format=rgb24`,
    "-f",
    "rawvideo",
    "-",
  ]);
}

export async function saveStill(
  video: string,
  frame: number,
  output: string,
): Promise<void> {
  await runCommand("ffmpeg", [
    "-v",
    "error",
    "-y",
    "-ss",
    String(frame / FRAMES_PER_SECOND),
    "-i",
    video,
    "-frames:v",
    "1",
    output,
  ]);
}

export async function saveContactSheet(
  stills: string[],
  output: string,
): Promise<void> {
  const columns = Math.min(CONTACT_SHEET_COLUMNS, stills.length);
  const rows = Math.ceil(stills.length / columns);
  const inputs = stills.flatMap((still) => ["-i", still]);
  const labels = stills.map((_, index) => `[${index}]`).join("");

  await runCommand("ffmpeg", [
    "-v",
    "error",
    "-y",
    ...inputs,
    "-filter_complex",
    `${labels}concat=n=${stills.length},scale=1280:-2,tile=${columns}x${rows}:padding=12:margin=12:color=${COLORS.background}`,
    "-frames:v",
    "1",
    output,
  ]);
}
