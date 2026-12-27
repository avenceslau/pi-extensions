import assert from "node:assert/strict";
import test from "node:test";
import { cameraFor, pointerKeys } from "./window-project.ts";
import { ffmpegFrameExpression } from "./ffmpeg-compose.ts";
import type { Plan, Revision, Settings } from "./plan.ts";
import { clampStep, type Recording } from "./record.ts";
import {
  buildTimeline,
  CANVAS,
  panelsFor,
  type Scene,
  type Shot,
  TITLE_BAR_PX,
  overviewStillFrames,
} from "./timeline.ts";

const VIEWPORT = { width: 1280, height: 800 };

const PLAN: Plan = {
  title: "Title",
  steps: [
    { title: "One", caption: "Short caption", actions: [] },
    { title: "Two", caption: "Short caption", actions: [] },
  ],
};

const HIGHLIGHT = { x: 900, y: 700, width: 300, height: 60 };
const MOVED_HIGHLIGHT = { ...HIGHLIGHT, x: 100 };

function recording(steps: [start: number, end: number][]): Recording {
  return {
    video: "recording.mp4",
    frames: 1000,
    steps: steps.map(([startFrame, endFrame]) => ({ startFrame, endFrame })),
    pointer: [],
    clicks: [],
    errors: [],
  };
}

function timelineFor(layout: Settings["layout"]) {
  const recordings = {
    before: recording([
      [10, 110],
      [110, 160],
    ]),
    after: recording([
      [20, 220],
      [220, 400],
    ]),
  };

  return buildTimeline(
    PLAN,
    // SAFETY: buildTimeline reads only the viewport and layout.
    { viewport: VIEWPORT, layout } as Settings,
    recordings,
    [{ before: HIGHLIGHT, after: MOVED_HIGHLIGHT }, undefined],
  );
}

function shotsOf(scene: Scene | undefined): Record<Revision, Shot> {
  const [before, after] = scene?.shots ?? [];
  assert.ok(before && after);

  return { before, after };
}

function firstScene(layout: Settings["layout"]) {
  const [scene] = timelineFor(layout).scenes;
  assert.ok(scene);

  return { scene, ...shotsOf(scene) };
}

test("side by side, both revisions start each step together and last as long", () => {
  for (const scene of timelineFor("side-by-side").scenes) {
    const { before, after } = shotsOf(scene);

    assert.equal(before.startFrame, after.startFrame);
    assert.equal(before.duration, after.duration);
    assert.equal(before.playbackEndFrameInShot, after.playbackEndFrameInShot);
    assert.ok(
      before.playbackEndFrameInShot >= before.lead + after.sourceFrames,
    );
  }
});

test("an element that moved is highlighted where each revision has it", () => {
  const { before, after } = firstScene("side-by-side");

  assert.deepEqual(before.highlight, HIGHLIGHT);
  assert.deepEqual(after.highlight, MOVED_HIGHLIGHT);
});

test("a step shorter than a frame still has one frame, inside the video", () => {
  assert.deepEqual(clampStep(20, 20, 100), {
    startFrame: 20,
    endFrame: 21,
  });
  assert.deepEqual(clampStep(100, 100, 100), {
    startFrame: 99,
    endFrame: 100,
  });
  assert.deepEqual(clampStep(90, 101, 100), {
    startFrame: 90,
    endFrame: 100,
  });
});

test("one after the other, the change follows the base without a gap", () => {
  const { scene, before, after } = firstScene("one-after-the-other");

  assert.equal(after.startFrame, before.startFrame + before.duration);
  assert.equal(
    scene.startFrame + scene.duration,
    after.startFrame + after.duration,
  );
});

test("the still shows the highlight before the camera moves in", () => {
  const { scene, before } = firstScene("side-by-side");
  const [frame, ...others] = overviewStillFrames(scene);

  assert.ok(frame !== undefined);
  assert.deepEqual(others, []);
  assert.ok(frame > before.startFrame + before.playbackEndFrameInShot);
  assert.ok(before.zoomStartFrameInShot);
  assert.ok(frame < before.startFrame + before.zoomStartFrameInShot);
});

test("one after the other, each revision gets a still", () => {
  const { scene } = firstScene("one-after-the-other");

  assert.equal(overviewStillFrames(scene).length, 2);
});

test("panels fit the canvas at any viewport, without overlapping", () => {
  for (const layout of ["focus", "side-by-side"] as const) {
    for (const viewport of [
      VIEWPORT,
      { width: 390, height: 844 },
      { width: 1920, height: 1080 },
    ]) {
      const { before, after } = panelsFor(viewport, layout);

      assert.ok(before.x >= 0);
      assert.ok(before.x + before.width <= after.x);
      assert.ok(after.x + after.width <= CANVAS.width);
      assert.ok(before.y - TITLE_BAR_PX >= 0);
      assert.ok(after.y - TITLE_BAR_PX >= 0);
      assert.ok(after.y + after.height <= CANVAS.height);
    }
  }
});

test("with the change in focus, both play together and nothing zooms", () => {
  const { scene, before, after } = firstScene("focus");
  const panels = panelsFor(VIEWPORT, "focus");

  assert.equal(before.startFrame, after.startFrame);
  assert.equal(after.zoomStartFrameInShot, undefined);
  assert.equal(overviewStillFrames(scene).length, 1);
  assert.ok(panels.after.width > 2 * panels.before.width);
});

test("a close-up never shows anything outside the page", () => {
  const camera = cameraFor(HIGHLIGHT, VIEWPORT);

  assert.ok(camera.zoom > 1);
  assert.ok(camera.x + VIEWPORT.width / camera.zoom / 2 <= VIEWPORT.width);
  assert.ok(camera.y + VIEWPORT.height / camera.zoom / 2 <= VIEWPORT.height);
});

test("the pointer starts where the previous step left it", () => {
  // SAFETY: pointerKeys reads only these three fields.
  const shot = { lead: 45, sourceStart: 100, sourceFrames: 50 } as Shot;

  const pointer = [
    { frame: 90, x: 1, y: 2 },
    { frame: 120, x: 5, y: 6 },
    { frame: 180, x: 9, y: 9 },
  ];

  assert.deepEqual(pointerKeys(shot, pointer, (sample) => sample)?.tx, [
    { at: 0, value: 1 },
    { at: 65, value: 5 },
  ]);
});

test("an expression follows its keys and then holds the last one", () => {
  assert.equal(
    ffmpegFrameExpression([
      { at: 0, value: 10 },
      { at: 4, value: 30 },
    ]),
    "between(n,0,3)*(10.0+5.0000*(n-0))+gte(n,4)*30.0",
  );
});
