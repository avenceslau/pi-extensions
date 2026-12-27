import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Type } from "typebox";
import { parseJson } from "./parse-json.ts";
import type { Settings } from "./plan.ts";
import { isInstalled, runCommand, runText } from "./run-command.ts";

const START_TIMEOUT_MS = 90_000;
const STOP_TIMEOUT_MS = 3_000;
const REQUEST_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 100;
const LOG_TAIL_CHARACTERS = 4_000;
const FIRST_SERVER_ERROR_STATUS = 500;
const SHORT_COMMIT_LENGTH = 7;

const INSTALL_COMMANDS: [lockfile: string, command: string][] = [
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
  ["yarn.lock", "yarn install --frozen-lockfile"],
  ["bun.lock", "bun install --frozen-lockfile"],
  ["package-lock.json", "npm ci"],
];

const ManifestSchema = Type.Object({
  dependencies: Type.Optional(Type.Object({})),
  devDependencies: Type.Optional(Type.Object({})),
});

export interface Checkout {
  directory: string;
  remove(): Promise<void>;
}

export function shortCommit(commit: string): string {
  return commit.slice(0, SHORT_COMMIT_LENGTH);
}

export async function resolveBase(
  repository: string,
  base: string | undefined,
): Promise<string> {
  // Git fails for a revision that does not exist, which is the question here.
  const git = (...args: string[]) =>
    runText("git", args, { cwd: repository }).catch(() => undefined);

  if (base) {
    const commit = await git("rev-parse", "--verify", `${base}^{commit}`);

    if (!commit) {
      throw new Error(`The base revision ${base} does not exist`);
    }

    return commit;
  }

  for (const trunk of ["origin/HEAD", "main", "master"]) {
    const commit = await git("merge-base", "HEAD", trunk);

    if (commit) {
      return commit;
    }
  }

  throw new Error('Could not find the base revision; set "base" in the plan');
}

export async function checkOutCommit(
  repository: string,
  commit: string,
): Promise<Checkout> {
  const branch = `ui-tour/${shortCommit(commit)}-${Date.now().toString(36)}`;
  const hasShirei = await isInstalled("shirei");
  let directory: string;

  if (hasShirei) {
    const output = await runText(
      "shirei",
      [
        "branch",
        branch,
        "--base",
        commit,
        "--no-open",
        "--print-path",
        "--install=none",
      ],
      { cwd: repository },
    );

    directory = output.split("\n").at(-1) ?? "";
  } else {
    directory = join(await mkdtemp(join(tmpdir(), "ui-tour-base-")), "base");
    await runCommand(
      "git",
      ["worktree", "add", "-b", branch, directory, commit],
      { cwd: repository },
    );
  }

  return {
    directory,
    async remove() {
      await runCommand("git", ["worktree", "remove", "--force", directory], {
        cwd: repository,
      });
      await runCommand("git", ["branch", "-D", branch], { cwd: repository });

      if (hasShirei) {
        await runCommand("shirei", ["worktrees", "prune", "--missing"], {
          cwd: repository,
        });
      }
    },
  };
}

async function defaultInstallCommand(
  directory: string,
): Promise<string | undefined> {
  const manifestFile = join(directory, "package.json");

  if (!existsSync(manifestFile)) {
    return undefined;
  }

  const { dependencies, devDependencies } = parseJson(
    ManifestSchema,
    await readFile(manifestFile, "utf8"),
    manifestFile,
  );

  if (!dependencies && !devDependencies) {
    return undefined;
  }

  const match = INSTALL_COMMANDS.find(([lockfile]) =>
    existsSync(join(directory, lockfile)),
  );

  return match?.[1] ?? "npm install";
}

export async function installDependencies(
  directory: string,
  settings: Settings,
  signal?: AbortSignal,
): Promise<void> {
  const command =
    settings.install === undefined
      ? await defaultInstallCommand(directory)
      : settings.install;

  if (command) {
    await runCommand("sh", ["-c", command], { cwd: directory, signal });
  }
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  // SAFETY: a server listening on a TCP port reports an address, not a pipe name.
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));

  return port;
}

export interface RunningApp {
  url: string;
  stop(): Promise<void>;
}

interface AppProcess {
  isRunning(): boolean;
  log(): string;
  stop(): Promise<void>;
}

function spawnApp(
  command: string,
  directory: string,
  port: string,
): AppProcess {
  // Its own process group, so stopping it also stops what the command started.
  const child = spawn("sh", ["-c", command], {
    cwd: directory,
    detached: true,
    env: { ...process.env, PORT: port, BROWSER: "none" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let log = "";

  const appendLog = (chunk: Buffer | string) => {
    log = (log + chunk.toString()).slice(-LOG_TAIL_CHARACTERS);
  };

  child.stdout.on("data", appendLog);
  child.stderr.on("data", appendLog);

  let running = true;

  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => {
      running = false;
      resolve();
    });
    // A missing app directory is reported here, and no exit event follows.
    child.once("error", (error) => {
      appendLog(error.message);
      running = false;
      resolve();
    });
  });

  const killGroup = (killSignal: NodeJS.Signals) => {
    if (!child.pid) {
      return;
    }

    try {
      process.kill(-child.pid, killSignal);
    } catch {
      // The group is already gone.
    }
  };

  const killOnExit = () => killGroup("SIGKILL");
  process.once("exit", killOnExit);

  return {
    isRunning: () => running,
    log: () => log.trim(),
    async stop() {
      killGroup("SIGTERM");
      await Promise.race([
        exited,
        sleep(STOP_TIMEOUT_MS, undefined, { ref: false }),
      ]);
      killGroup("SIGKILL");
      process.off("exit", killOnExit);
    },
  };
}

export async function startApp(
  directory: string,
  settings: Settings,
  signal?: AbortSignal,
): Promise<RunningApp> {
  const port = String(await freePort());
  const command = settings.start.replaceAll("{port}", port);
  const url = settings.url.replaceAll("{port}", port).replace(/\/$/, "");
  const app = spawnApp(command, directory, port);
  const deadline = Date.now() + START_TIMEOUT_MS;

  while (!(await answers(url))) {
    const problem = startProblem(app.isRunning(), deadline, signal);

    if (problem) {
      await app.stop();
      throw new Error(`\`${command}\` ${problem}\n${app.log()}`);
    }

    await sleep(POLL_INTERVAL_MS);
  }

  return { url, stop: app.stop };
}

function startProblem(
  running: boolean,
  deadline: number,
  signal: AbortSignal | undefined,
): string | undefined {
  if (signal?.aborted) {
    return "was cancelled";
  }

  if (!running) {
    return "exited before the app answered";
  }

  return Date.now() > deadline ? "did not answer in time" : undefined;
}

async function answers(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    return response.status < FIRST_SERVER_ERROR_STATUS;
  } catch {
    return false;
  }
}
