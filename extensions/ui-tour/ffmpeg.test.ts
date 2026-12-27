import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { encodeFrames, readRgbFrame, type TimedFrame } from "./ffmpeg.ts";
import { runCommand, runText } from "./run-command.ts";

async function recordedColors(
  context: TestContext,
  frames: [color: string, time: number][],
  endTime: number,
) {
  // The quote checks that paths are escaped in the list of frames.
  const directory = await mkdtemp(join(tmpdir(), "ui-tour's ffmpeg-"));
  context.after(() => rm(directory, { recursive: true, force: true }));

  const files: TimedFrame[] = [];

  for (const [color, time] of frames) {
    const file = join(directory, `${color}.jpg`);
    await runCommand("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=${color}:size=64x64`,
      "-frames:v",
      "1",
      file,
    ]);
    files.push({ file, time });
  }

  const video = join(directory, "video.mp4");
  const { frameCount } = await encodeFrames(files, endTime, video);

  const framesInFile = await runText("ffprobe", [
    "-v",
    "error",
    "-count_frames",
    "-show_entries",
    "stream=nb_read_frames",
    "-of",
    "csv=p=0",
    video,
  ]);

  assert.equal(framesInFile, String(frameCount));

  return {
    frameCount,
    redAt: async (frame: number) => {
      const pixels = await readRgbFrame(video, frame, { width: 2, height: 2 });

      return pixels.readUInt8(0);
    },
  };
}

test("a recording lasts as long as it took, and changes when the page did", async (context) => {
  const { frameCount, redAt } = await recordedColors(
    context,
    [
      ["red", 10_000],
      ["blue", 10_500],
    ],
    15_000,
  );

  assert.equal(frameCount, 300);
  assert.ok((await redAt(28)) > 200);
  assert.ok((await redAt(32)) < 50);
});

test("a page that never changes is recorded at its full length", async (context) => {
  for (const milliseconds of [5, 400, 1_300]) {
    const { frameCount } = await recordedColors(
      context,
      [["red", 10_000]],
      10_000 + milliseconds,
    );

    assert.equal(frameCount, Math.max(1, Math.round(milliseconds * 0.06)));
  }
});
