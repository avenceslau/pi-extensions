import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { errorMessage } from "./error-message.ts";
import type { Project } from "./bloodshot-project.ts";
import { compressForUpload } from "./ffmpeg.ts";
import type { Revision, Size } from "./plan.ts";
import type { Recording } from "./record.ts";
import { runText } from "./run-command.ts";
import type { Timeline } from "./timeline.ts";
import { tourProject } from "./tour-project.ts";
import { windowProject } from "./window-project.ts";

/** Where extensions/ui-tour/build-bloodshot-renderer.sh installs the renderer. */
function rendererPath(): string {
  const dataHome =
    process.env["XDG_DATA_HOME"] ?? join(homedir(), ".local/share");

  return join(dataHome, "pi-ui-tour/project_render");
}

function bloodshotCommand(): string {
  const installed = join(homedir(), ".local/bin/bloodshot");

  return existsSync(installed) ? installed : "bloodshot";
}

async function bloodshot(
  args: string[],
  signal?: AbortSignal,
): Promise<string> {
  const env = { ...process.env };
  const renderer = rendererPath();

  // Released command-line builds hand rendering to this separately built program.
  if (!env["BLOODSHOT_PROJECT_RENDER"] && existsSync(renderer)) {
    env["BLOODSHOT_PROJECT_RENDER"] = renderer;
  }

  try {
    return await runText(bloodshotCommand(), ["project", ...args], {
      env,
      signal,
    });
  } catch (error) {
    throw new Error(explainFailure(error), { cause: error });
  }
}

function explainFailure(cause: unknown): string {
  const message = errorMessage(cause);

  if (message.includes("ENOENT")) {
    return "Bloodshot is not installed";
  }

  if (message.includes("cannot run ")) {
    return "Bloodshot's renderer is not installed; build it with extensions/ui-tour/build-bloodshot-renderer.sh";
  }

  return message;
}

async function saveJson(path: string, content: Project): Promise<string> {
  await writeFile(path, `${JSON.stringify(content, null, 2)}\n`);

  return path;
}

export async function renderWithBloodshot(options: {
  timeline: Timeline;
  recordings: Record<Revision, Recording>;
  viewport: Size;
  browser: string;
  directory: string;
  output: string;
  signal?: AbortSignal | undefined;
}): Promise<void> {
  const { timeline, recordings, viewport, directory, signal } = options;

  const saveWindow = (revision: Revision) =>
    saveJson(
      join(directory, `${revision}.json`),
      windowProject(revision, timeline, recordings[revision], viewport),
    );

  const windowFiles = {
    before: await saveWindow("before"),
    after: await saveWindow("after"),
  };

  const project = await tourProject(timeline, windowFiles, options.browser);
  const projectFile = await saveJson(join(directory, "tour.json"), project);
  const uncompressed = join(directory, "uncompressed.mp4");

  await bloodshot(["render", projectFile, "-o", uncompressed], signal);
  await compressForUpload(uncompressed, options.output, signal);
  await rm(uncompressed);
}
