import { FRAMES_PER_SECOND } from "./ffmpeg.ts";
import type { Box } from "./page.ts";
import type { Plan, Revision, Settings, Size } from "./plan.ts";
import { recordedStep, type Recording } from "./record.ts";

export const CANVAS: Size = { width: 2560, height: 1440 };
export const ZOOM_FRAMES = 36;

const LEAD_FRAMES = 45;
const PRE_ZOOM_HIGHLIGHT_FRAMES = 80;
const UNZOOMED_HIGHLIGHT_FRAMES = 150;
const CLOSE_UP_FRAMES = 110;
const STILL_FRAMES = 50;
const FRAMES_BEFORE_CUT = 24;
const WORDS_PER_SECOND = 3.5;
const MARGIN_PX = 48;
const PANEL_GAP_PX = 40;
const PANEL_TOP_PX = 250;
const PANEL_BOTTOM_PX = 1130;
export const TITLE_BAR_PX = 48;

const FOCUS_MARGIN_PX = 80;
const FOCUS_COLUMN_WIDTH_PX = 568;
const FOCUS_COLUMN_GAP_PX = 72;
const FOCUS_AFTER_HEIGHT_PX = 1100;
const FOCUS_BEFORE_HEIGHT_PX = 400;

export interface Shot {
  revision: Revision;
  startFrame: number;
  duration: number;
  lead: number;
  sourceStart: number;
  sourceFrames: number;
  playbackEndFrameInShot: number;
  zoomStartFrameInShot?: number | undefined;
  highlight?: Box | undefined;
}

export interface Scene {
  startFrame: number;
  duration: number;
  title: string;
  caption: string;
  shots: Shot[];
}

export type StepHighlight = Record<Revision, Box> | undefined;

export interface Timeline {
  frames: number;
  layout: Settings["layout"];
  scenes: Scene[];
  panels: Record<Revision, Box>;
}

export interface TextAreas {
  heading: { x: number; y: number; width: number };
  /** Without one of its own, the caption follows the heading. */
  caption?: { x: number; y: number; width: number };
}

/** Video encoders and Bloodshot only accept even sizes and positions. */
export function roundToEven(pixels: number): number {
  return Math.round(pixels / 2) * 2;
}

function fitInside(viewport: Size, width: number, height: number): Size {
  const scale = Math.min(width / viewport.width, height / viewport.height);

  return {
    width: roundToEven(viewport.width * scale),
    height: roundToEven(viewport.height * scale),
  };
}

function focusPanels(viewport: Size): Record<Revision, Box> {
  const areaX = FOCUS_MARGIN_PX + FOCUS_COLUMN_WIDTH_PX + FOCUS_COLUMN_GAP_PX;
  const areaWidth = CANVAS.width - FOCUS_MARGIN_PX - areaX;
  const after = fitInside(viewport, areaWidth, FOCUS_AFTER_HEIGHT_PX);

  const afterY = roundToEven(
    (CANVAS.height - after.height - TITLE_BAR_PX) / 2 + TITLE_BAR_PX,
  );

  const before = fitInside(
    viewport,
    FOCUS_COLUMN_WIDTH_PX,
    FOCUS_BEFORE_HEIGHT_PX,
  );

  return {
    before: {
      ...before,
      x: FOCUS_MARGIN_PX,
      y: afterY + after.height - before.height,
    },
    after: {
      ...after,
      x: roundToEven(areaX + (areaWidth - after.width) / 2),
      y: afterY,
    },
  };
}

export function panelsFor(
  viewport: Size,
  layout: Settings["layout"],
): Record<Revision, Box> {
  if (layout === "focus") {
    return focusPanels(viewport);
  }

  const innerWidth = CANVAS.width - 2 * MARGIN_PX;
  const availableHeight = PANEL_BOTTOM_PX - PANEL_TOP_PX;
  const sideBySide = layout === "side-by-side";

  const { width, height } = fitInside(
    viewport,
    sideBySide ? (innerWidth - PANEL_GAP_PX) / 2 : innerWidth,
    availableHeight,
  );

  const y = roundToEven(PANEL_TOP_PX + (availableHeight - height) / 2);
  const center = CANVAS.width / 2;

  const panelAt = (x: number): Box => ({
    x: roundToEven(x),
    y,
    width,
    height,
  });

  if (!sideBySide) {
    const panel = panelAt(center - width / 2);

    return { before: panel, after: panel };
  }

  return {
    before: panelAt(center - PANEL_GAP_PX / 2 - width),
    after: panelAt(center + PANEL_GAP_PX / 2),
  };
}

export function textAreasFor({ layout, panels }: Timeline): TextAreas {
  if (layout === "focus") {
    return {
      heading: {
        x: FOCUS_MARGIN_PX,
        y: panels.after.y - TITLE_BAR_PX,
        width: FOCUS_COLUMN_WIDTH_PX,
      },
    };
  }

  return {
    heading: { x: MARGIN_PX, y: 56, width: CANVAS.width - 2 * MARGIN_PX },
    caption: { x: 160, y: 1180, width: CANVAS.width - 320 },
  };
}

function readingFrames(caption: string): number {
  const words = caption.split(/\s+/).length;

  return Math.round((1 + words / WORDS_PER_SECOND) * FRAMES_PER_SECOND);
}

export function buildTimeline(
  plan: Plan,
  settings: Settings,
  recordings: Record<Revision, Recording>,
  highlights: StepHighlight[],
): Timeline {
  const playsTogether = settings.layout !== "one-after-the-other";
  const zooms = settings.layout !== "focus";

  const highlightFrames = zooms
    ? PRE_ZOOM_HIGHLIGHT_FRAMES + CLOSE_UP_FRAMES
    : UNZOOMED_HIGHLIGHT_FRAMES;

  const scenes: Scene[] = [];
  let sceneStart = 0;

  for (const [index, step] of plan.steps.entries()) {
    const highlight = highlights[index];
    const holdFrames = highlight ? highlightFrames : STILL_FRAMES;

    const sources = (["before", "after"] as const).map((revision) => {
      const { startFrame, endFrame } = recordedStep(
        recordings[revision],
        index,
      );

      return {
        revision,
        sourceStart: startFrame,
        sourceFrames: endFrame - startFrame,
      };
    });

    const longest = Math.max(
      ...sources.map(({ sourceFrames }) => sourceFrames),
    );

    const shots: Shot[] = [];
    let shotStart = sceneStart;
    let sceneEnd = sceneStart;

    for (const source of sources) {
      const playbackEnd =
        LEAD_FRAMES + (playsTogether ? longest : source.sourceFrames);

      // In sequence, the second shot continues a caption that is already on screen.
      const reading =
        playsTogether || shots.length === 0 ? readingFrames(step.caption) : 0;

      const duration = Math.max(playbackEnd + holdFrames, reading);

      shots.push({
        ...source,
        startFrame: shotStart,
        duration,
        lead: LEAD_FRAMES,
        playbackEndFrameInShot: playbackEnd,
        zoomStartFrameInShot:
          highlight && zooms
            ? playbackEnd + PRE_ZOOM_HIGHLIGHT_FRAMES
            : undefined,
        highlight: highlight?.[source.revision],
      });
      sceneEnd = shotStart + duration;

      if (!playsTogether) {
        shotStart = sceneEnd;
      }
    }

    scenes.push({
      startFrame: sceneStart,
      duration: sceneEnd - sceneStart,
      title: step.title,
      caption: step.caption,
      shots,
    });
    sceneStart = sceneEnd;
  }

  return {
    frames: sceneStart,
    layout: settings.layout,
    scenes,
    panels: panelsFor(settings.viewport, settings.layout),
  };
}

export function overviewStillFrames(scene: Scene): number[] {
  const frames = scene.shots.map((shot) => {
    const overviewEnd = shot.zoomStartFrameInShot ?? shot.duration;

    return shot.startFrame + overviewEnd - FRAMES_BEFORE_CUT;
  });

  return [...new Set(frames)];
}
