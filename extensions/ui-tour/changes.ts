import type { Box } from "./page.ts";
import type { Size } from "./plan.ts";

const CELL = 16;
const MIN_NOTICEABLE_RGB_DIFFERENCE = 36;
const CHANGED_PIXELS_PER_CELL = 6;

/** A region larger than this share of the page points at nothing in particular. */
const LARGEST_SHARE = 0.4;

function changedCells(
  before: Uint8Array,
  after: Uint8Array,
  size: Size,
): Set<number> {
  const columns = Math.ceil(size.width / CELL);
  const counts = new Map<number, number>();

  const channelDifference = (index: number) =>
    Math.abs((before[index] ?? 0) - (after[index] ?? 0));

  for (let pixel = 0; pixel < size.width * size.height; pixel += 1) {
    const offset = pixel * 3;

    const difference =
      channelDifference(offset) +
      channelDifference(offset + 1) +
      channelDifference(offset + 2);

    if (difference < MIN_NOTICEABLE_RGB_DIFFERENCE) {
      continue;
    }

    const x = pixel % size.width;
    const y = Math.floor(pixel / size.width);
    const cell = Math.floor(y / CELL) * columns + Math.floor(x / CELL);
    counts.set(cell, (counts.get(cell) ?? 0) + 1);
  }

  return new Set(
    [...counts].flatMap(([cell, count]) =>
      count >= CHANGED_PIXELS_PER_CELL ? [cell] : [],
    ),
  );
}

function groupCells(cells: Set<number>, size: Size): Box[] {
  const columns = Math.ceil(size.width / CELL);
  const remaining = new Set(cells);
  const groups: number[][] = [];

  for (const first of cells) {
    if (!remaining.delete(first)) {
      continue;
    }

    const group = [first];

    // The array grows while it is walked, until no unvisited neighbor is left.
    for (const cell of group) {
      const unvisited = neighborsOf(cell, columns).filter((neighbor) =>
        remaining.delete(neighbor),
      );

      group.push(...unvisited);
    }

    groups.push(group);
  }

  return groups
    .toSorted((left, right) => right.length - left.length)
    .map((group) => boundsOf(group, columns, size));
}

function neighborsOf(cell: number, columns: number): number[] {
  const reach = [-2, -1, 0, 1, 2];
  const column = cell % columns;

  return reach.flatMap((rows) =>
    reach.flatMap((offset) => {
      const isInside = column + offset >= 0 && column + offset < columns;

      return isInside ? [cell + rows * columns + offset] : [];
    }),
  );
}

function boundsOf(cells: number[], columns: number, size: Size): Box {
  const cellLefts = cells.map((cell) => (cell % columns) * CELL);
  const cellTops = cells.map((cell) => Math.floor(cell / columns) * CELL);
  const x = Math.min(...cellLefts);
  const y = Math.min(...cellTops);

  return {
    x,
    y,
    width: Math.min(size.width, Math.max(...cellLefts) + CELL) - x,
    height: Math.min(size.height, Math.max(...cellTops) + CELL) - y,
  };
}

function union(left: Box, right: Box): Box {
  const x = Math.min(left.x, right.x);
  const y = Math.min(left.y, right.y);

  return {
    x,
    y,
    width: Math.max(left.x + left.width, right.x + right.width) - x,
    height: Math.max(left.y + left.height, right.y + right.height) - y,
  };
}

export function findChangedArea(
  before: Uint8Array,
  after: Uint8Array,
  size: Size,
): Box | undefined {
  const largestArea = size.width * size.height * LARGEST_SHARE;
  const isSmall = (box: Box) => box.width * box.height <= largestArea;

  const [largest, ...others] = groupCells(
    changedCells(before, after, size),
    size,
  );

  if (!largest || !isSmall(largest)) {
    return undefined;
  }

  let area = largest;

  for (const other of others) {
    const combined = union(area, other);

    if (isSmall(combined)) {
      area = combined;
    }
  }

  return area;
}
