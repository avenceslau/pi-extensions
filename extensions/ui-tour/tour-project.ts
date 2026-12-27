import { COLORS } from "./appearance.ts";
import {
  type Clip,
  glide,
  type Layers,
  type Project,
  type Rect,
} from "./bloodshot-project.ts";
import { FRAMES_PER_SECOND } from "./ffmpeg.ts";
import type { Revision } from "./plan.ts";
import { type FittedText, fitTexts } from "./text-layout.ts";
import {
  CANVAS,
  roundToEven,
  type Scene,
  textAreasFor,
  type Timeline,
  TITLE_BAR_PX,
} from "./timeline.ts";

const FONT_WEIGHTS = {
  regular: 400,
  medium: 500,
  semibold: 600,
  bold: 700,
};

const TAIL_SHARE = 0.3;
const CAPTION_DELAY_FRAMES = 8;
const TEXT_GLIDE_FRAMES = 34;
const TEXT_GLIDE_PX = 28;
const TEXT_FADE_IN_FRAMES = 18;
const TEXT_FADE_OUT_FRAMES = 12;
const WINDOW_GLIDE_FRAMES = 44;
const WINDOW_GLIDE_PX: Record<Revision, number> = { before: 72, after: 40 };
const WINDOW_FADE_IN_FRAMES = 20;
const WINDOW_RADIUS: Record<Revision, number> = { before: 14, after: 20 };

const TRACKS = {
  background: 0,
  beforeWindow: 2,
  afterWindow: 3,
  title: 5,
  body: 6,
};

interface TextBlock {
  id: string;
  track: number;
  at: number;
  duration: number;
  x: number;
  width: number;
  /** A height on the canvas, or the block this one follows. */
  y: { top: number } | { below: string; gap: number };
  text: string;
  size: number;
  minSize: number;
  lineHeight: number;
  maxLines: number;
  color: string;
  weight: keyof typeof FONT_WEIGHTS;
  align: "left" | "center";
}

function sceneBlocks(
  scene: Scene,
  index: number,
  timeline: Timeline,
): TextBlock[] {
  const { heading, caption } = textAreasFor(timeline);
  const titleId = `scene${index}.title`;
  // The first frame doubles as the video's thumbnail, so nothing is missing from it.
  const captionDelay = scene.startFrame === 0 ? 0 : CAPTION_DELAY_FRAMES;

  return [
    {
      id: titleId,
      track: TRACKS.title,
      at: scene.startFrame,
      duration: scene.duration,
      x: heading.x,
      width: heading.width,
      y: { top: heading.y },
      text: scene.title,
      size: 64,
      minSize: 40,
      lineHeight: 1.12,
      maxLines: caption ? 1 : 4,
      color: COLORS.text,
      weight: "semibold",
      align: "left",
    },
    {
      id: `scene${index}.caption`,
      track: TRACKS.body,
      at: scene.startFrame + captionDelay,
      duration: scene.duration - captionDelay,
      x: caption?.x ?? heading.x,
      width: caption?.width ?? heading.width,
      y: caption ? { top: caption.y } : { below: titleId, gap: 36 },
      text: scene.caption,
      size: caption ? 46 : 36,
      minSize: 28,
      lineHeight: 1.45,
      maxLines: caption ? 2 : 8,
      color: COLORS.muted,
      weight: "regular",
      align: caption ? "center" : "left",
    },
  ];
}

function placeBlocks(blocks: TextBlock[], fitted: FittedText[]): Layers {
  const media: Project["media"] = {};
  const clips: Clip[] = [];
  const bottoms = new Map<string, number>();

  for (const [index, block] of blocks.entries()) {
    const { lines, size } = fitted[index] ?? {
      lines: [block.text],
      size: block.size,
    };

    const lineHeight = Math.round(size * block.lineHeight);
    const height = roundToEven(lines.length * lineHeight);

    const top =
      "below" in block.y
        ? (bottoms.get(block.y.below) ?? 0) + block.y.gap
        : block.y.top;

    bottoms.set(block.id, top + height);
    media[block.id] = {
      type: "text",
      text: lines.join("\n"),
      size,
      line_height: lineHeight,
      color: block.color,
      weight: block.weight,
      align: block.align,
      valign: "top",
    };
    clips.push({
      id: block.id,
      track: block.track,
      src: block.id,
      at: block.at,
      in: 0,
      duration: block.duration,
      rect: [
        roundToEven(block.x),
        roundToEven(top),
        roundToEven(block.width),
        // Bloodshot cuts text at its box, which would clip a tail such as a y's.
        height + roundToEven(size * TAIL_SHARE),
      ],
      fade_in: block.at === 0 ? 0 : TEXT_FADE_IN_FRAMES,
      fade_out: TEXT_FADE_OUT_FRAMES,
      transform: { ty: glide(TEXT_GLIDE_PX, 0, TEXT_GLIDE_FRAMES) },
    });
  }

  return { media, clips };
}

function windowClips(timeline: Timeline): Clip[] {
  const together = timeline.layout !== "one-after-the-other";
  const shots = timeline.scenes.flatMap((scene) => scene.shots);

  const appearances = together
    ? (["before", "after"] as const).map((revision) => ({
        revision,
        startFrame: 0,
        duration: timeline.frames,
      }))
    : shots;

  return appearances.map(({ revision, startFrame, duration }) => {
    const { x, y, width, height } = timeline.panels[revision];
    const rect: Rect = [x, y - TITLE_BAR_PX, width, height + TITLE_BAR_PX];

    return {
      id: `${revision}${startFrame}`,
      track: revision === "before" ? TRACKS.beforeWindow : TRACKS.afterWindow,
      src: revision,
      at: startFrame,
      in: startFrame,
      duration,
      audio: false,
      rect,
      fade_in: startFrame === 0 ? 0 : WINDOW_FADE_IN_FRAMES,
      transform: {
        ty: glide(WINDOW_GLIDE_PX[revision], 0, WINDOW_GLIDE_FRAMES),
      },
      effects: [
        {
          type: "frame",
          rect,
          radius: WINDOW_RADIUS[revision],
          border_width: 1.5,
          border: [1, 1, 1, 0.12],
          shadow_alpha: 0.6,
          shadow_dy: 36,
          shadow_softness: 80,
        },
      ],
    };
  });
}

export async function tourProject(
  timeline: Timeline,
  windowFiles: Record<Revision, string>,
  browser: string,
): Promise<Project> {
  const blocks = timeline.scenes.flatMap((scene, index) =>
    sceneBlocks(scene, index, timeline),
  );

  const fitted = await fitTexts(
    browser,
    blocks.map((block) => ({
      ...block,
      weight: FONT_WEIGHTS[block.weight],
    })),
  );

  const texts = placeBlocks(blocks, fitted);
  const always = { at: 0, in: 0, duration: timeline.frames };

  return {
    version: 1,
    rate: String(FRAMES_PER_SECOND),
    size: [CANVAS.width, CANVAS.height],
    media: {
      background: { type: "solid", color: COLORS.background },
      before: { type: "comp", path: windowFiles.before },
      after: { type: "comp", path: windowFiles.after },
      ...texts.media,
    },
    clips: [
      {
        ...always,
        id: "background",
        track: TRACKS.background,
        src: "background",
      },
      ...windowClips(timeline),
      ...texts.clips,
    ],
  };
}
