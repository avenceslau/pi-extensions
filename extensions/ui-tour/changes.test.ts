import assert from "node:assert/strict";
import test from "node:test";
import { findChangedArea } from "./changes.ts";
import type { Box } from "./page.ts";

const SIZE = { width: 640, height: 400 };

function picture(...boxes: Box[]): Uint8Array {
  const pixels = new Uint8Array(SIZE.width * SIZE.height * 3).fill(240);

  for (const { x, y, width, height } of boxes) {
    for (let row = y; row < y + height; row += 1) {
      const start = (row * SIZE.width + x) * 3;
      pixels.fill(20, start, start + width * 3);
    }
  }

  return pixels;
}

test("equal pictures have no changed area", () => {
  assert.equal(findChangedArea(picture(), picture(), SIZE), undefined);
});

test("the changed area surrounds what is new", () => {
  const toast = { x: 480, y: 320, width: 128, height: 48 };

  assert.deepEqual(findChangedArea(picture(), picture(toast), SIZE), toast);
});

test("a few stray pixels are ignored", () => {
  const speck = { x: 10, y: 10, width: 2, height: 2 };

  assert.equal(findChangedArea(picture(), picture(speck), SIZE), undefined);
});

test("a change across the whole page is not worth pointing at", () => {
  const page = { x: 0, y: 0, width: 640, height: 400 };

  assert.equal(findChangedArea(picture(), picture(page), SIZE), undefined);
});

test("changes too far apart keep only the largest", () => {
  const large = { x: 0, y: 0, width: 160, height: 64 };
  const small = { x: 608, y: 368, width: 32, height: 32 };

  assert.deepEqual(
    findChangedArea(picture(), picture(large, small), SIZE),
    large,
  );
});
