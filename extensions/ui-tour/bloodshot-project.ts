import type { Size } from "./plan.ts";

export interface Key {
  at: number;
  value: number;
  ease?: "smooth" | "hold" | "bezier";
  bezier?: [number, number, number, number];
}

type Keyed = number | Key[];

/** A clip's movement, in pixels, scale factors and its own frames. */
export interface Transform {
  tx?: Keyed;
  ty?: Keyed;
  scale_x?: Keyed;
  scale_y?: Keyed;
  opacity?: Keyed;
  anchor_x?: number;
  anchor_y?: number;
}

export interface Effect {
  type: "blur" | "frame";
  radius: number;
  edge?: "transparent";
  rect?: Rect;
  border_width?: number;
  border?: [number, number, number, number];
  shadow_alpha?: number;
  shadow_dy?: number;
  shadow_softness?: number;
}

/** Bloodshot's source types: a movie file, a nested project, a solid, text or a vector path. */
export type Media =
  | string
  | { type: "comp"; path: string }
  | { type: "solid"; color: string; radius?: number }
  | {
      type: "text";
      text: string;
      size: number;
      color: string;
      weight: string;
      align: "left" | "center" | "right";
      valign: "top" | "center";
      line_height?: number;
    }
  | {
      type: "path";
      viewbox: readonly [number, number];
      commands: readonly (readonly (string | number)[])[];
      fill?: string;
      stroke?: string;
      stroke_width?: number;
    };

export interface Clip {
  id: string;
  track: number;
  src: string;
  at: number;
  in: number;
  duration: number;
  rect?: Rect;
  fit?: "stretch";
  speed?: string;
  audio?: boolean;
  parent?: string;
  fade_in?: number;
  fade_out?: number;
  transform?: Transform;
  effects?: Effect[];
}

export interface Project {
  version: 1;
  rate: string;
  size: [number, number];
  media: Record<string, Media>;
  groups?: Record<string, { transform: Transform }>;
  clips: Clip[];
}

/** Sources and the clips that show them, which together draw one part of a project. */
export interface Layers {
  media: Project["media"];
  clips: Clip[];
}

export type Rect = [x: number, y: number, width: number, height: number];

/** Puts a Bézier curve's control points where it best approximates a quarter circle. */
const CIRCLE_CONTROL_POINT_SHARE = 0.4477;

/** Starts fast and lands softly. */
export function glide(from: number, to: number, frames: number): Key[] {
  return [
    { at: 0, value: from, ease: "bezier", bezier: [0.16, 1, 0.3, 1] },
    { at: frames, value: to },
  ];
}

export function roundedRectangle(size: Size, inset: number, radius: number) {
  const right = size.width - inset;
  const bottom = size.height - inset;
  const controlInset = radius * CIRCLE_CONTROL_POINT_SHARE;

  return [
    ["M", inset + radius, inset],
    ["L", right - radius, inset],
    [
      "C",
      right - controlInset,
      inset,
      right,
      inset + controlInset,
      right,
      inset + radius,
    ],
    ["L", right, bottom - radius],
    [
      "C",
      right,
      bottom - controlInset,
      right - controlInset,
      bottom,
      right - radius,
      bottom,
    ],
    ["L", inset + radius, bottom],
    [
      "C",
      inset + controlInset,
      bottom,
      inset,
      bottom - controlInset,
      inset,
      bottom - radius,
    ],
    ["L", inset, inset + radius],
    [
      "C",
      inset,
      inset + controlInset,
      inset + controlInset,
      inset,
      inset + radius,
      inset,
    ],
    ["Z"],
  ];
}
