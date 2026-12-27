import {
  COLORS,
  POINTER_OUTLINE,
  POINTER_SIZE,
  POINTER_TIP,
  REVISION_COLORS,
  REVISION_NAMES,
} from "./appearance.ts";
import {
  type Clip,
  type Key,
  type Layers,
  type Project,
  type Rect,
  roundedRectangle,
} from "./bloodshot-project.ts";
import { FRAMES_PER_SECOND } from "./ffmpeg.ts";
import type { Box } from "./page.ts";
import type { Revision, Size } from "./plan.ts";
import type { PointerFrame, Recording } from "./record.ts";
import {
  roundToEven,
  type Shot,
  type Timeline,
  TITLE_BAR_PX,
  ZOOM_FRAMES,
} from "./timeline.ts";

const LARGEST_ZOOM = 1.7;
const SMALLEST_ZOOM = 1.15;
const CLOSE_UP_HIGHLIGHT_SHARE = 0.62;
const HIGHLIGHT_PADDING = 10;
const HIGHLIGHT_RADIUS = 18;
const HIGHLIGHT_FADE_IN_FRAMES = 22;
const HIGHLIGHT_FADE_OUT_FRAMES = 14;
const LARGEST_RADIUS_SHARE = 0.25;
const RING_STROKE: Record<Revision, number> = { before: 3, after: 4 };
const RIPPLE_FRAMES = 28;
const RIPPLE_DIAMETER_PX = 84;
const PRESS_DOWN_FRAMES = 4;
const PRESS_FRAMES = 14;
const PRESSED_SCALE = 0.84;

/** Keeps the pointer visible in a small window and modest in a large one. */
const POINTER_SCALE_RANGE = { smallest: 0.7, largest: 1.25 };
const TITLE_BAR_TEXT_SIZE = 24;
const TITLE_BAR_PADDING_PX = 20;

/** One clip can be on a track at a time, and higher tracks cover lower ones. */
const TRACKS = {
  footage: 0,
  spotlight: 9,
  ring: 10,
  firstRipple: 12,
  pointerOutline: 20,
  pointerFill: 21,
  titleBar: 30,
  name: 31,
};

const RIPPLE_TRACK_COUNT = 4;

export interface Camera {
  zoom: number;
  x: number;
  y: number;
}

export function cameraFor(box: Box, panel: Size): Camera {
  const zoom = Math.min(
    LARGEST_ZOOM,
    (panel.width * CLOSE_UP_HIGHLIGHT_SHARE) / box.width,
    (panel.height * CLOSE_UP_HIGHLIGHT_SHARE) / box.height,
  );

  if (zoom < SMALLEST_ZOOM) {
    return { zoom: 1, x: panel.width / 2, y: panel.height / 2 };
  }

  const clampCenter = (center: number, length: number) => {
    const half = length / zoom / 2;

    return Math.min(length - half, Math.max(half, center));
  };

  return {
    zoom,
    x: clampCenter(box.x + box.width / 2, panel.width),
    y: clampCenter(box.y + box.height / 2, panel.height),
  };
}

export function highlightBox(box: Box, scale: number, panel: Size): Box {
  const x = Math.max(0, box.x * scale - HIGHLIGHT_PADDING);
  const y = Math.max(0, box.y * scale - HIGHLIGHT_PADDING);

  const right = Math.min(
    panel.width,
    (box.x + box.width) * scale + HIGHLIGHT_PADDING,
  );

  const bottom = Math.min(
    panel.height,
    (box.y + box.height) * scale + HIGHLIGHT_PADDING,
  );

  return {
    x: roundToEven(x),
    y: roundToEven(y),
    width: roundToEven(right - x),
    height: roundToEven(bottom - y),
  };
}

function footageClips(shot: Shot, recording: Recording, page: Size): Clip[] {
  const { startFrame, lead, sourceStart, sourceFrames, duration } = shot;

  const lastFrame = Math.min(
    recording.frames - 1,
    sourceStart + sourceFrames - 1,
  );

  const id = `footage${startFrame}`;

  const footage = {
    track: TRACKS.footage,
    src: "recording",
    audio: false,
    rect: [0, 0, page.width, page.height],
    fit: "stretch",
  } satisfies Partial<Clip>;

  const playedFrames = lead + sourceFrames;

  return [
    {
      ...footage,
      id,
      at: startFrame,
      in: sourceStart,
      duration: lead,
      speed: "0",
    },
    {
      ...footage,
      id: `${id}.play`,
      at: startFrame + lead,
      in: sourceStart,
      duration: sourceFrames,
    },
    {
      ...footage,
      id: `${id}.end`,
      at: startFrame + playedFrames,
      in: lastFrame,
      duration: duration - playedFrames,
      speed: "0",
    },
  ].filter((clip) => clip.duration > 0);
}

export function pointerKeys(
  shot: Shot,
  pointer: PointerFrame[],
  toPixels: (sample: PointerFrame) => { x: number; y: number },
): { tx: Key[]; ty: Key[] } | undefined {
  const { sourceStart, sourceFrames, lead } = shot;
  const earlier = pointer.findLast(({ frame }) => frame <= sourceStart);

  const during = pointer.filter(
    ({ frame }) => frame > sourceStart && frame < sourceStart + sourceFrames,
  );

  const first = earlier ?? during[0];

  if (!first) {
    return undefined;
  }

  const positions = new Map([[0, toPixels(first)]]);

  for (const sample of during) {
    positions.set(lead + sample.frame - sourceStart, toPixels(sample));
  }

  const entries = [...positions];

  return {
    tx: entries.map(([at, { x }]) => ({ at, value: x })),
    ty: entries.map(([at, { y }]) => ({ at, value: y })),
  };
}

interface CameraMove {
  startFrame: number;
  from: Camera;
  to: Camera;
}

class CameraTrack {
  private readonly moves: CameraMove[] = [];
  private readonly wholePage: Camera;
  private camera: Camera;
  private readonly panel: Size;

  constructor(panel: Size) {
    this.panel = panel;
    this.wholePage = { zoom: 1, x: panel.width / 2, y: panel.height / 2 };
    this.camera = this.wholePage;
  }

  moveTo(startFrame: number, camera: Camera): void {
    this.moves.push({ startFrame, from: this.camera, to: camera });
    this.camera = camera;
  }

  showWholePage(startFrame: number): void {
    if (this.camera !== this.wholePage) {
      this.moveTo(startFrame, this.wholePage);
    }
  }

  transform() {
    const { width, height } = this.panel;
    const scale = this.keys(({ zoom }) => zoom);

    return {
      scale_x: scale,
      scale_y: scale,
      tx: this.keys(({ zoom, x }) => (width / 2 - x) * zoom),
      // Zoom turns around the middle of the window, which has a title bar above the page.
      ty: this.keys(
        ({ zoom, y }) =>
          (TITLE_BAR_PX / 2) * (1 + zoom) + (height / 2 - y) * zoom,
      ),
    };
  }

  private keys(measure: (camera: Camera) => number): Key[] {
    const moves = this.moves.flatMap(({ startFrame, from, to }): Key[] => [
      { at: startFrame, value: measure(from), ease: "smooth" },
      { at: startFrame + ZOOM_FRAMES, value: measure(to) },
    ]);

    return [{ at: 0, value: measure(this.wholePage) }, ...moves];
  }
}

function pointerMedia(): Project["media"] {
  const outline = {
    type: "path",
    viewbox: [POINTER_SIZE.width, POINTER_SIZE.height],
    commands: POINTER_OUTLINE,
  } as const;

  return {
    "pointer.outline": { ...outline, stroke: "#FFFFFF", stroke_width: 4 },
    "pointer.fill": { ...outline, fill: COLORS.pointer },
  };
}

function isDuring(shot: Shot, { frame }: PointerFrame): boolean {
  return (
    frame >= shot.sourceStart && frame < shot.sourceStart + shot.sourceFrames
  );
}

/** The pointer dips under each click, as a finger would press. */
function pressKeys(shot: Shot, clicks: PointerFrame[]): Key[] {
  const keys: Key[] = [{ at: 0, value: 1 }];
  let readyAt = 1;

  for (const { frame } of clicks.filter((click) => isDuring(shot, click))) {
    const pressAt = shot.lead + frame - shot.sourceStart;

    if (pressAt < readyAt) {
      continue;
    }

    keys.push(
      { at: pressAt, value: 1, ease: "smooth" },
      { at: pressAt + PRESS_DOWN_FRAMES, value: PRESSED_SCALE, ease: "smooth" },
      { at: pressAt + PRESS_FRAMES, value: 1 },
    );
    readyAt = pressAt + PRESS_FRAMES + 1;
  }

  return keys;
}

function pointerClips(
  shot: Shot,
  { pointer, clicks }: Recording,
  scale: number,
): Clip[] {
  const { smallest, largest } = POINTER_SCALE_RANGE;
  const wantedScale = Math.min(largest, Math.max(smallest, scale));
  const width = roundToEven(POINTER_SIZE.width * wantedScale);
  const pointerScale = width / POINTER_SIZE.width;

  const tip = {
    x: POINTER_TIP.x * pointerScale,
    y: POINTER_TIP.y * pointerScale,
  };

  const position = pointerKeys(shot, pointer, ({ x, y }) => ({
    x: x * scale - tip.x,
    y: y * scale - tip.y,
  }));

  if (!position) {
    return [];
  }

  const press = pressKeys(shot, clicks);

  const layers = [
    ["outline", TRACKS.pointerOutline],
    ["fill", TRACKS.pointerFill],
  ] as const;

  return layers.map(([part, track]) => ({
    id: `pointer${shot.startFrame}.${part}`,
    track,
    src: `pointer.${part}`,
    at: shot.startFrame,
    in: 0,
    duration: shot.duration,
    rect: [0, 0, width, roundToEven(POINTER_SIZE.height * pointerScale)],
    transform: {
      ...position,
      scale_x: press,
      scale_y: press,
      anchor_x: tip.x,
      anchor_y: tip.y,
    },
  }));
}

function rippleClips(
  shot: Shot,
  clicks: PointerFrame[],
  scale: number,
): Clip[] {
  const size = roundToEven(RIPPLE_DIAMETER_PX * scale);

  return clicks
    .values()
    .filter((click) => isDuring(shot, click))
    .map(({ frame, x, y }, index): Clip => {
      const start = shot.lead + frame - shot.sourceStart;

      const growth: Key[] = [
        { at: 0, value: 0.25, ease: "smooth" },
        { at: RIPPLE_FRAMES, value: 1 },
      ];

      return {
        id: `ripple${shot.startFrame}.${index}`,
        // Quick clicks overlap, and a track holds one clip at a time.
        track: TRACKS.firstRipple + (index % RIPPLE_TRACK_COUNT),
        src: "ripple",
        at: shot.startFrame + start,
        in: 0,
        duration: Math.min(RIPPLE_FRAMES, shot.duration - start),
        rect: [
          roundToEven(x * scale - size / 2),
          roundToEven(y * scale - size / 2),
          size,
          size,
        ],
        transform: {
          scale_x: growth,
          scale_y: growth,
          opacity: [
            { at: 0, value: 0.55, ease: "smooth" },
            { at: RIPPLE_FRAMES, value: 0 },
          ],
        },
      };
    })
    .toArray();
}

/** Dims the page around the highlight and draws a ring on its edge. */
function highlightLayers(shot: Shot, box: Box, page: Size): Layers {
  const radius = Math.min(
    HIGHLIGHT_RADIUS,
    Math.min(box.width, box.height) * LARGEST_RADIUS_SHARE,
  );

  const stroke = RING_STROKE[shot.revision];
  const outline = roundedRectangle(box, stroke / 2, radius);
  const id = `highlight${shot.startFrame}`;

  const shown = {
    at: shot.startFrame + shot.playbackEndFrameInShot,
    in: 0,
    duration: shot.duration - shot.playbackEndFrameInShot,
    fade_in: HIGHLIGHT_FADE_IN_FRAMES,
    fade_out: HIGHLIGHT_FADE_OUT_FRAMES,
  };

  return {
    media: {
      [`${id}.spotlight`]: {
        type: "path",
        viewbox: [page.width, page.height],
        commands: [
          // The page runs the other way around than the box, which leaves the box open.
          ["M", 0, 0],
          ["L", 0, page.height],
          ["L", page.width, page.height],
          ["L", page.width, 0],
          ["Z"],
          ...outline.map(([command, ...numbers]) => [
            command,
            ...numbers.map(
              (position, index) =>
                Number(position) + (index % 2 === 0 ? box.x : box.y),
            ),
          ]),
        ],
        fill: COLORS.spotlight,
      },
      [`${id}.ring`]: {
        type: "path",
        viewbox: [box.width, box.height],
        commands: outline,
        stroke: REVISION_COLORS[shot.revision],
        stroke_width: stroke,
      },
    },
    clips: [
      {
        ...shown,
        id: `${id}.spotlight`,
        track: TRACKS.spotlight,
        src: `${id}.spotlight`,
        rect: [0, 0, page.width, page.height],
      },
      {
        ...shown,
        id: `${id}.ring`,
        track: TRACKS.ring,
        src: `${id}.ring`,
        rect: [box.x, box.y, box.width, box.height],
      },
    ],
  };
}

function titleBar(revision: Revision, timeline: Timeline): Layers {
  const { width } = timeline.panels[revision];
  const always = { at: 0, in: 0, duration: timeline.frames };

  const text = {
    type: "text",
    size: TITLE_BAR_TEXT_SIZE,
    valign: "center",
  } as const;

  const textRect: Rect = [
    TITLE_BAR_PADDING_PX,
    0,
    roundToEven(width - 2 * TITLE_BAR_PADDING_PX),
    TITLE_BAR_PX,
  ];

  return {
    media: {
      titleBar: { type: "solid", color: COLORS.titleBar },
      name: {
        ...text,
        text: REVISION_NAMES[revision],
        color: REVISION_COLORS[revision],
        weight: "semibold",
        align: "left",
      },
    },
    clips: [
      {
        ...always,
        id: "titleBar",
        track: TRACKS.titleBar,
        src: "titleBar",
        rect: [0, 0, width, TITLE_BAR_PX],
      },
      {
        ...always,
        id: "name",
        track: TRACKS.name,
        src: "name",
        rect: textRect,
      },
    ],
  };
}

export function windowProject(
  revision: Revision,
  timeline: Timeline,
  recording: Recording,
  viewport: Size,
): Project {
  const { width, height } = timeline.panels[revision];
  const page = { width, height };
  const scale = width / viewport.width;
  const camera = new CameraTrack(page);
  const bar = titleBar(revision, timeline);
  const pageClips: Clip[] = [];

  const media: Project["media"] = {
    recording: recording.video,
    ripple: { type: "solid", color: "#3B82F6", radius: RIPPLE_DIAMETER_PX / 2 },
    ...pointerMedia(),
    ...bar.media,
  };

  const shots = timeline.scenes
    .flatMap((scene) => scene.shots)
    .filter((shot) => shot.revision === revision);

  for (const shot of shots) {
    camera.showWholePage(shot.startFrame);
    pageClips.push(
      ...footageClips(shot, recording, page),
      ...pointerClips(shot, recording, scale),
      ...rippleClips(shot, recording.clicks, scale),
    );

    if (!shot.highlight) {
      continue;
    }

    const box = highlightBox(shot.highlight, scale, page);
    const layers = highlightLayers(shot, box, page);

    Object.assign(media, layers.media);
    pageClips.push(...layers.clips);

    if (shot.zoomStartFrameInShot !== undefined) {
      camera.moveTo(
        shot.startFrame + shot.zoomStartFrameInShot,
        cameraFor(box, page),
      );
    }
  }

  return {
    version: 1,
    rate: String(FRAMES_PER_SECOND),
    size: [width, height + TITLE_BAR_PX],
    media,
    groups: { page: { transform: camera.transform() } },
    clips: [
      ...pageClips.map((clip) => ({ ...clip, parent: "page" })),
      ...bar.clips,
    ],
  };
}
