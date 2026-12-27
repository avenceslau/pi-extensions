import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { glob, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { CdpConnection } from "./cdp.ts";
import type { Size } from "./plan.ts";

// Chrome Headless Shell comes first: it cannot open a window, starts faster and
// uses about half the memory of a full Chrome running headless.
const HEADLESS_SHELL_PATTERNS = [
  "Library/Caches/ms-playwright/chromium_headless_shell-*/*/{chrome-headless-shell,headless_shell}",
  ".cache/ms-playwright/chromium_headless_shell-*/*/{chrome-headless-shell,headless_shell}",
  ".cache/puppeteer/chrome-headless-shell/*/*/chrome-headless-shell",
];

const CLOSE_TIMEOUT_MS = 3_000;

const INSTALLED_BROWSERS = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

export async function findBrowser(): Promise<string> {
  for (const pattern of HEADLESS_SHELL_PATTERNS) {
    const matches = await Array.fromAsync(glob(pattern, { cwd: homedir() }));

    const newest = matches
      .toSorted((left, right) =>
        left.localeCompare(right, "en", { numeric: true }),
      )
      .at(-1);

    if (newest) {
      return join(homedir(), newest);
    }
  }

  const installed = INSTALLED_BROWSERS.find((path) => existsSync(path));

  if (!installed) {
    throw new Error(
      "No headless browser found. Install one with: npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer",
    );
  }

  return installed;
}

export interface HeadlessBrowser {
  connection: CdpConnection;
  close(): Promise<void>;
}

export async function launchHeadlessBrowser(
  executable: string,
  viewport: Size,
): Promise<HeadlessBrowser> {
  const profile = await mkdtemp(join(tmpdir(), "ui-tour-profile-"));

  const child = spawn(
    executable,
    [
      "--headless=new",
      // The browser exits when this pipe closes, so it cannot outlive its parent.
      "--remote-debugging-pipe",
      `--user-data-dir=${profile}`,
      // Chrome's own sandbox cannot start inside a sandboxed shell or most
      // containers; this browser only ever opens the app under review.
      "--no-sandbox",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--mute-audio",
      "--hide-scrollbars",
      // Screencast frames only reach full resolution with the scale set here.
      "--force-device-scale-factor=2",
      `--window-size=${viewport.width},${viewport.height}`,
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  );

  const exited = new Promise<void>((resolve, reject) => {
    child.once("exit", () => resolve());
    child.once("error", reject);
  });

  const [, , , toBrowser, fromBrowser] = child.stdio;

  // SAFETY: spawn gives the pipes in stdio[3] and stdio[4] the directions Chrome reads and writes.
  const connection = new CdpConnection(
    toBrowser as Writable,
    fromBrowser as Readable,
  );

  const close = async () => {
    try {
      await stopBrowser(child, connection, exited);
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 5 });
    }
  };

  try {
    await Promise.race([
      connection.openPage(),
      exited.then(() => {
        throw new Error(`${executable} exited before opening a page`);
      }),
    ]);
  } catch (error) {
    // The reason it did not start matters more than a failed cleanup.
    await close().catch(() => undefined);
    throw error;
  }

  return { connection, close };
}

async function stopBrowser(
  child: ChildProcess,
  connection: CdpConnection,
  exited: Promise<void>,
): Promise<void> {
  const killTimer = setTimeout(() => child.kill("SIGKILL"), CLOSE_TIMEOUT_MS);

  // The reply is lost when the browser exits first, which is the goal here.
  await connection.run("Browser.close").catch(() => undefined);
  await exited;
  clearTimeout(killTimer);
}
