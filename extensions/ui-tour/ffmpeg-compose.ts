import { rm, writeFile } from "node:fs/promises";
import { Type } from "typebox";
import { join } from "node:path";
import {
  COLORS,
  POINTER_OUTLINE,
  POINTER_SIZE,
  POINTER_TIP,
  REVISION_COLORS,
  REVISION_NAMES,
} from "./appearance.ts";
import { highlightBox, pointerKeys } from "./window-project.ts";
import { launchHeadlessBrowser } from "./browser.ts";
import { BT709_FLAGS, concatFileLine, FRAMES_PER_SECOND } from "./ffmpeg.ts";
import type { Revision, Size } from "./plan.ts";
import type { Recording } from "./record.ts";
import { runCommand } from "./run-command.ts";
import {
  CANVAS,
  type Scene,
  type Shot,
  textAreasFor,
  type Timeline,
  TITLE_BAR_PX,
} from "./timeline.ts";

const ENCODING = [
  "-r",
  String(FRAMES_PER_SECOND),
  "-c:v",
  "libx264",
  "-preset",
  "fast",
  "-crf",
  "18",
  ...BT709_FLAGS,
];

const FrameTreeSchema = Type.Object({
  frameTree: Type.Object({ frame: Type.Object({ id: Type.String() }) }),
});

const ScreenshotSchema = Type.Object({ data: Type.String() });

const CARD_INPUT = 0;
const POINTER_INPUT = 1;
const FIRST_VIDEO_INPUT = 2;

const HIGHLIGHT_STROKE_PX = 5;
const POINTER_KEY_INTERVAL = 3;

const CARD_STYLE = `
  * { box-sizing: border-box; margin: 0; }
  body {
    position: relative; width: ${CANVAS.width}px; height: ${CANVAS.height}px;
    color: ${COLORS.muted}; font: 44px/1.4 system-ui, sans-serif;
    background: ${COLORS.background};
  }
  h1 { color: ${COLORS.text}; font-size: 64px; font-weight: 600; line-height: 1.12; }
  .heading { position: absolute; }
  .heading p { margin-top: 28px; font-size: 36px; }
  .caption { position: absolute; text-align: center; }
  .bar {
    position: absolute; display: flex; align-items: center; justify-content: space-between;
    height: ${TITLE_BAR_PX}px; padding: 0 20px; border-radius: 14px 14px 0 0;
    background: ${COLORS.titleBar}; font-size: 24px;
  }
  .before b { color: ${REVISION_COLORS.before}; }
  .after b { color: ${REVISION_COLORS.after}; }`;

const POINTER_PATH = POINTER_OUTLINE.map((command) => command.join(" ")).join(
  "",
);

const POINTER_IMAGE = `<body style="margin:0"><svg width="${POINTER_SIZE.width}"
  height="${POINTER_SIZE.height}"><path d="${POINTER_PATH}" fill="${COLORS.pointer}"
  stroke="#fff" stroke-width="2.5" stroke-linejoin="round"/></svg>`;

interface ExpressionKey {
  at: number;
  value: number;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function sceneCard(scene: Scene, shots: Shot[], timeline: Timeline): string {
  const { heading, caption } = textAreasFor(timeline);

  const place = ({ x, y, width }: { x: number; y: number; width: number }) =>
    `left:${x}px;top:${y}px;width:${width}px`;

  const captionText = escapeHtml(scene.caption);

  const bars = shots.map(({ revision }) => {
    const { x, y, width } = timeline.panels[revision];

    return `<div class="bar ${revision}" style="${place({ x, y: y - TITLE_BAR_PX, width })}">
      <b>${REVISION_NAMES[revision]}</b></div>`;
  });

  return `<style>${CARD_STYLE}</style>
    <div class="heading" style="${place(heading)}">
      <h1>${escapeHtml(scene.title)}</h1>
      ${caption ? "" : `<p>${captionText}</p>`}
    </div>
    ${caption ? `<div class="caption" style="${place(caption)}">${captionText}</div>` : ""}
    ${bars.join("")}`;
}

/** Draws HTML to PNG files, since many ffmpeg builds cannot draw text. */
async function drawImages(
  browser: string,
  images: { html: string; size: Size; file: string }[],
): Promise<void> {
  const { connection, close } = await launchHeadlessBrowser(browser, CANVAS);

  try {
    const { frameTree } = await connection.send(
      "Page.getFrameTree",
      {},
      FrameTreeSchema,
    );

    await connection.run("Emulation.setDeviceMetricsOverride", {
      ...CANVAS,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await connection.run("Emulation.setDefaultBackgroundColorOverride", {
      color: { r: 0, g: 0, b: 0, a: 0 },
    });

    for (const { html, size, file } of images) {
      await connection.run("Page.setDocumentContent", {
        frameId: frameTree.frame.id,
        html,
      });

      const { data } = await connection.send(
        "Page.captureScreenshot",
        { format: "png", clip: { x: 0, y: 0, ...size, scale: 1 } },
        ScreenshotSchema,
      );

      await writeFile(file, Buffer.from(data, "base64"));
    }
  } finally {
    await close();
  }
}

export function ffmpegFrameExpression(keys: ExpressionKey[]): string {
  const [first, ...later] = keys;

  if (!first) {
    throw new Error("An expression needs at least one key");
  }

  const parts: string[] = [];
  let from = first;

  for (const key of later) {
    const slope = (key.value - from.value) / (key.at - from.at);

    parts.push(
      `between(n,${from.at},${key.at - 1})*(${from.value.toFixed(1)}+${slope.toFixed(4)}*(n-${from.at}))`,
    );
    from = key;
  }

  return [...parts, `gte(n,${from.at})*${from.value.toFixed(1)}`].join("+");
}

function panelFilters(
  shot: Shot,
  index: number,
  recording: Recording,
  panel: Size,
  viewport: Size,
): string[] {
  const input = index + FIRST_VIDEO_INPUT;
  const scale = panel.width / viewport.width;
  const seconds = (frames: number) => (frames / FRAMES_PER_SECOND).toFixed(4);

  const footage = [
    `trim=start_frame=${shot.sourceStart}:end_frame=${shot.sourceStart + shot.sourceFrames}`,
    "setpts=PTS-STARTPTS",
    `tpad=start_mode=clone:start_duration=${seconds(shot.lead)}:stop_mode=clone:stop_duration=${seconds(shot.duration)}`,
    `scale=${panel.width}:${panel.height}`,
  ];

  if (shot.highlight) {
    const { x, y, width, height } = highlightBox(shot.highlight, scale, panel);
    const box = [x, y, width, height].join(":");

    footage.push(
      `drawbox=${box}:${REVISION_COLORS[shot.revision]}:${HIGHLIGHT_STROKE_PX}:enable='gte(n,${shot.playbackEndFrameInShot})'`,
    );
  }

  const keys = pointerKeys(shot, recording.pointer, ({ x, y }) => ({
    x: x * scale - POINTER_TIP.x,
    y: y * scale - POINTER_TIP.y,
  }));

  if (!keys) {
    return [`[${input}]${footage.join(",")}[panel${index}]`];
  }

  // Fewer keys keep the expression short, and the path looks just as smooth.
  const expression = (pointerPath: ExpressionKey[]) =>
    ffmpegFrameExpression(
      pointerPath.filter(
        (_, position) =>
          position % POINTER_KEY_INTERVAL === 0 ||
          position === pointerPath.length - 1,
      ),
    );

  return [
    `[${input}]${footage.join(",")}[footage${index}]`,
    `[footage${index}][${POINTER_INPUT}]overlay=x='${expression(keys.tx)}':y='${expression(keys.ty)}'[panel${index}]`,
  ];
}

function panelsOverCardFilters(
  shots: Shot[],
  timeline: Timeline,
  recordings: Record<Revision, Recording>,
  viewport: Size,
): string {
  const filters: string[] = [];

  for (const [index, shot] of shots.entries()) {
    const panel = timeline.panels[shot.revision];
    const recording = recordings[shot.revision];
    const below = index === 0 ? `[${CARD_INPUT}]` : `[canvas${index - 1}]`;

    filters.push(
      ...panelFilters(shot, index, recording, panel, viewport),
      `${below}[panel${index}]overlay=${panel.x}:${panel.y}[canvas${index}]`,
    );
  }

  return filters.join(";");
}

interface Edit {
  browser: string;
  timeline: Timeline;
  recordings: Record<Revision, Recording>;
  viewport: Size;
  directory: string;
  output: string;
  signal?: AbortSignal | undefined;
}

interface Segment {
  shots: Shot[];
  duration: number;
  html: string;
  cardImage: string;
  video: string;
}

function planSegments({ timeline, directory }: Edit): Segment[] {
  const { scenes, layout } = timeline;

  const groups = scenes.flatMap((scene) => {
    const shotGroups =
      layout === "one-after-the-other"
        ? scene.shots.map((shot) => [shot])
        : [scene.shots];

    return shotGroups.map((shots) => ({
      shots,
      html: sceneCard(scene, shots, timeline),
    }));
  });

  return groups.map((group, index) => ({
    ...group,
    duration: Math.max(...group.shots.map(({ duration }) => duration)),
    cardImage: join(directory, `card-${index}.png`),
    video: join(directory, `part-${index}.mp4`),
  }));
}

async function renderSegment(
  segment: Segment,
  pointerImage: string,
  { timeline, recordings, viewport, signal }: Edit,
): Promise<void> {
  const { shots } = segment;

  const stillImage = (image: string) => [
    "-loop",
    "1",
    "-framerate",
    String(FRAMES_PER_SECOND),
    "-i",
    image,
  ];

  await runCommand(
    "ffmpeg",
    [
      "-v",
      "error",
      "-y",
      ...stillImage(segment.cardImage),
      ...stillImage(pointerImage),
      ...shots.flatMap(({ revision }) => ["-i", recordings[revision].video]),
      "-filter_complex",
      panelsOverCardFilters(shots, timeline, recordings, viewport),
      "-map",
      `[canvas${shots.length - 1}]`,
      "-frames:v",
      String(segment.duration),
      ...ENCODING,
      segment.video,
    ],
    { signal },
  );
}

async function joinVideos(
  videos: string[],
  output: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  const videosList = `${output}.ffconcat`;
  const lines = ["ffconcat version 1.0", ...videos.map(concatFileLine)];

  await writeFile(videosList, lines.join("\n"));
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
      videosList,
      "-c",
      "copy",
      "-movflags",
      "+faststart",
      output,
    ],
    { signal },
  );
  await rm(videosList);
}

export async function composeWithFfmpeg(edit: Edit): Promise<void> {
  const { directory, signal } = edit;
  const segments = planSegments(edit);
  const pointerImage = join(directory, "pointer.png");

  await drawImages(edit.browser, [
    { html: POINTER_IMAGE, size: POINTER_SIZE, file: pointerImage },
    ...segments.map(({ html, cardImage }) => ({
      html,
      size: CANVAS,
      file: cardImage,
    })),
  ]);

  for (const segment of segments) {
    await renderSegment(segment, pointerImage, edit);
  }

  await joinVideos(
    segments.map(({ video }) => video),
    edit.output,
    signal,
  );
}
