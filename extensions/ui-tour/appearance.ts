import type { Revision, Size } from "./plan.ts";

export const COLORS = {
  background: "#07080B",
  text: "#F7F8FA",
  muted: "#A7ADB8",
  titleBar: "#14161B",
  spotlight: "#05070B4D",
  accent: "#FFB224",
  pointer: "#111827",
};

export const REVISION_COLORS: Record<Revision, string> = {
  before: "#E3E6EC",
  after: COLORS.accent,
};

export const REVISION_NAMES: Record<Revision, string> = {
  before: "Before",
  after: "After",
};

export const POINTER_SIZE: Size = { width: 32, height: 40 };
export const POINTER_TIP = { x: 4, y: 3 };

export const POINTER_OUTLINE = [
  ["M", 4, 3],
  ["L", 4, 30],
  ["L", 11, 24],
  ["L", 16, 35],
  ["L", 21, 33],
  ["L", 16, 22],
  ["L", 25, 22],
  ["Z"],
];
