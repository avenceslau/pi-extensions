import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { TSchema } from "typebox";
import { setTimeout as sleep } from "node:timers/promises";
import type { CdpConnection } from "./cdp.ts";
import { readRgbFrame } from "./ffmpeg.ts";
import type { Box } from "./page.ts";
import type { Settings } from "./plan.ts";
import { type Frame, Screencast } from "./record.ts";
import { panelsFor } from "./timeline.ts";
import { createTour } from "./tour.ts";

const DEMO = new URL("test-app/", import.meta.url).pathname;
const VIEWPORT = { width: 1280, height: 800 };

async function demoRepository(context: TestContext): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "ui-tour-test-"));

  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
      { cwd: directory },
    );

  context.after(() => rm(directory, { recursive: true, force: true }));
  await cp(DEMO, directory, { recursive: true });

  const script = join(directory, "app.js");
  const withToast = await readFile(script, "utf8");

  await writeFile(script, withToast.replace("  toast.showPopover();\n", ""));
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "Add the settings page");
  git("switch", "-qc", "toast");
  await writeFile(script, withToast);
  git("commit", "-qam", "Show a toast");

  return directory;
}

const SAVE_ACTIONS = [{ goto: "/" }, { click: "[data-testid=save]" }];

async function writePlan(directory: string, steps: object[]): Promise<string> {
  const path = join(directory, "toast.plan.json");
  await writeFile(path, JSON.stringify({ title: "A toast", steps }));

  return path;
}

function countGreen(pixels: Buffer, width: number, area: Box): number {
  let count = 0;

  for (let y = area.y; y < area.y + area.height; y += 2) {
    for (let x = area.x; x < area.x + area.width; x += 2) {
      const offset = (y * width + x) * 3;
      const red = pixels.readUInt8(offset);
      const green = pixels.readUInt8(offset + 1);
      const blue = pixels.readUInt8(offset + 2);

      if (green > 100 && red < 60 && blue < 100) {
        count += 1;
      }
    }
  }

  return count;
}

test("a tour shows the toast only after the change, and cleans up", async (context) => {
  const directory = await demoRepository(context);

  const planPath = await writePlan(directory, [
    {
      title: "Save",
      caption: "A toast appears",
      actions: [
        ...SAVE_ACTIONS,
        { expect: "#toast", text: "Settings saved", only: "after" },
      ],
    },
  ]);

  const tour = await createTour({
    cwd: directory,
    planPath,
    onProgress: () => undefined,
  });

  const [step] = tour.steps;
  const [stillFile] = step?.stills ?? [];

  assert.ok(stillFile);
  assert.equal(step?.hasHighlight, true);
  assert.deepEqual(tour.pageErrors, { before: [], after: [] });

  const size = { width: 2560, height: 1440 };
  const still = await readRgbFrame(stillFile, 0, size);
  const panels = panelsFor(VIEWPORT, "focus");

  assert.equal(countGreen(still, size.width, panels.before), 0);
  assert.ok(countGreen(still, size.width, panels.after) > 500);

  const worktrees = execFileSync("git", ["worktree", "list"], {
    cwd: directory,
    encoding: "utf8",
  });

  const branches = execFileSync("git", ["branch", "--list", "ui-tour/*"], {
    cwd: directory,
    encoding: "utf8",
  });

  assert.equal(worktrees.trim().split("\n").length, 1);
  assert.equal(branches, "");
});

test("a step that only works after the change says how to fix the plan", async (context) => {
  const directory = await demoRepository(context);

  const planPath = await writePlan(directory, [
    {
      title: "Save",
      caption: "A toast appears",
      actions: [...SAVE_ACTIONS, { expect: "#toast" }],
    },
  ]);

  await assert.rejects(
    createTour({ cwd: directory, planPath, onProgress: () => undefined }),
    /Step 1 \("Save"\) failed on the before revision: nothing visible matches #toast.*set "only"/s,
  );
});

test("a failed run leaves the repository's ignore file alone and no tour to publish", async (context) => {
  const directory = await demoRepository(context);
  const ignoreFile = join(directory, ".gitignore");
  const planPath = join(directory, "toast.plan.json");

  await writeFile(ignoreFile, "dist/\n");
  await mkdir(join(directory, "toast"));
  await writeFile(join(directory, "toast", "tour-result.json"), "{}");
  await writeFile(
    planPath,
    JSON.stringify({
      title: "A toast",
      settings: { output: ".", directory: "missing" },
      steps: [{ title: "Save", caption: "Look", actions: [{ goto: "/" }] }],
    }),
  );

  await assert.rejects(
    createTour({ cwd: directory, planPath, onProgress: () => undefined }),
    /exited before the app answered.*ENOENT/s,
  );

  assert.equal(await readFile(ignoreFile, "utf8"), "dist/\n");
  assert.deepEqual(await readdir(join(directory, "toast")), ["edit"]);
});

test("a frame that cannot be saved fails the recording, not the process", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "ui-tour-frames-"));
  context.after(() => rm(directory, { recursive: true, force: true }));

  let showFrame: (event: Frame) => void = () => undefined;

  // SAFETY: Screencast only listens for frames and runs commands that need no reply.
  const connection = {
    on(_event: string, _schema: TSchema, listener: typeof showFrame) {
      showFrame = listener;
    },
    run: async () => undefined,
    sendIgnoringErrors: () => undefined,
  } as unknown as CdpConnection;

  const framesDirectory = join(directory, "frames");
  const screencast = new Screencast(connection, framesDirectory);

  // SAFETY: start reads only the viewport.
  await screencast.start({ viewport: VIEWPORT } as Settings);
  await rm(framesDirectory, { recursive: true });
  showFrame({ data: "", sessionId: 1, metadata: { timestamp: 1 } });
  await sleep(100);

  await assert.rejects(screencast.stop(), /Could not save the recording/);
});

test("without Bloodshot's renderer, ffmpeg composes the tour and says why", async (context) => {
  const directory = await demoRepository(context);

  const planPath = await writePlan(directory, [
    {
      title: "Open",
      caption: "Nothing moves the pointer in this step",
      highlight: "h1",
      actions: [{ goto: "/" }, { expect: "h1" }],
    },
  ]);

  const { XDG_DATA_HOME, BLOODSHOT_PROJECT_RENDER } = process.env;
  const original = { XDG_DATA_HOME, BLOODSHOT_PROJECT_RENDER };

  context.after(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });
  process.env["XDG_DATA_HOME"] = directory;
  process.env["BLOODSHOT_PROJECT_RENDER"] = "";

  const tour = await createTour({
    cwd: directory,
    planPath,
    onProgress: () => undefined,
  });

  assert.equal(tour.composer, "ffmpeg");
  assert.match(tour.bloodshotFailure ?? "", /Bloodshot.* not installed/);
});
