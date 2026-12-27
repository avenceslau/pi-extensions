import { setTimeout as sleep } from "node:timers/promises";
import { type Static, type TSchema, Type } from "typebox";
import type { CdpConnection, CommandParams } from "./cdp.ts";
import { parseValue } from "./parse-json.ts";
import {
  chooseOptionScript,
  fixedDateScript,
  localStorageScript,
  locateScript,
  PAGE_IS_PAINTED,
  scrollScript,
  SELECT_FIELD_TEXT,
} from "./page-scripts.ts";
import type { Action, Mock, Settings, Theme } from "./plan.ts";
import { readStorageState, type StoredOrigin } from "./storage-state.ts";

const ELEMENT_TIMEOUT_MS = 8_000;
const LOAD_TIMEOUT_MS = 30_000;
const POINTER_INTERVAL_MS = 16;
const SHORTEST_MOVE_MS = 300;
const LONGEST_MOVE_MS = 800;
const PAUSE_BEFORE_CLICK_MS = 120;
const POINTER_START_SHARE = { x: 0.5, y: 0.6 };
const POINTER_TARGET_HEIGHT_SHARE = 0.65;
const DEFAULT_MOCK_STATUS = 200;
const BUTTON_HELD_MS = 60;
const TYPING_INTERVAL_MS = 45;
const SMOOTH_SCROLL_MS = 700;
const POLL_INTERVAL_MS = 50;

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PointerSample {
  time: number;
  x: number;
  y: number;
}

const ExceptionDetailsSchema = Type.Object({
  text: Type.String(),
  exception: Type.Optional(
    Type.Object({ description: Type.Optional(Type.String()) }),
  ),
});

type ExceptionDetails = Static<typeof ExceptionDetailsSchema>;

const ExceptionEventSchema = Type.Object({
  exceptionDetails: ExceptionDetailsSchema,
});

const NavigationSchema = Type.Object({
  errorText: Type.Optional(Type.String()),
  loaderId: Type.Optional(Type.String()),
});

const EvaluationSchema = Type.Object({
  result: Type.Object({ value: Type.Optional(Type.Unknown()) }),
  exceptionDetails: Type.Optional(ExceptionDetailsSchema),
});

const PausedRequestSchema = Type.Object({
  requestId: Type.String(),
  request: Type.Object({
    url: Type.String(),
    headers: Type.Record(Type.String(), Type.String()),
  }),
});

const LocatedSchema = Type.Object({
  count: Type.Integer(),
  text: Type.Optional(Type.String()),
  box: Type.Optional(
    Type.Object({
      x: Type.Number(),
      y: Type.Number(),
      width: Type.Number(),
      height: Type.Number(),
    }),
  ),
});

const ANY_EVENT = Type.Unknown();

function exceptionMessage(details: ExceptionDetails): string {
  return details.exception?.description ?? details.text;
}

const KEY_CODES: Partial<Record<string, number>> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  Space: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
};

const MODIFIERS: Partial<Record<string, number>> = {
  Alt: 1,
  Control: 2,
  Meta: 4,
  Shift: 8,
};

export class Page {
  readonly pointer: PointerSample[] = [];
  readonly clicks: PointerSample[] = [];
  readonly errors: string[] = [];
  private position: { x: number; y: number };
  private readonly connection: CdpConnection;
  private readonly baseUrl: string;

  private constructor(
    connection: CdpConnection,
    baseUrl: string,
    settings: Settings,
  ) {
    this.connection = connection;
    this.baseUrl = baseUrl;
    this.position = {
      x: Math.round(settings.viewport.width * POINTER_START_SHARE.x),
      y: Math.round(settings.viewport.height * POINTER_START_SHARE.y),
    };
  }

  static async open(
    connection: CdpConnection,
    baseUrl: string,
    settings: Settings,
  ): Promise<Page> {
    const page = new Page(connection, baseUrl, settings);

    connection.on(
      "Runtime.exceptionThrown",
      ExceptionEventSchema,
      ({ exceptionDetails }) => {
        page.errors.push(exceptionMessage(exceptionDetails));
      },
    );
    connection.on("Page.javascriptDialogOpening", ANY_EVENT, () => {
      connection.sendIgnoringErrors("Page.handleJavaScriptDialog", {
        accept: true,
      });
    });

    await connection.run("Page.enable");
    await connection.run("Runtime.enable");
    await connection.run("Emulation.setDeviceMetricsOverride", {
      ...settings.viewport,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await connection.run("Emulation.setFocusEmulationEnabled", {
      enabled: true,
    });
    await page.setTheme(settings.theme);

    if (settings.now !== null) {
      await connection.run("Page.addScriptToEvaluateOnNewDocument", {
        source: fixedDateScript(settings.now),
      });
    }

    if (settings.storageState) {
      await page.restoreStorage(settings.storageState);
    }

    if (settings.mocks.length > 0) {
      await page.mockRequests(settings.mocks);
    }

    return page;
  }

  async perform(action: Action): Promise<void> {
    if (action.goto !== undefined) {
      await this.goto(action.goto);
    } else if (action.click !== undefined) {
      await this.click(action.click);
    } else if (action.hover !== undefined) {
      await this.movePointerTo(action.hover);
    } else if (action.type !== undefined) {
      await this.type(action.type, action.into ?? "");
    } else if (action.select !== undefined) {
      await this.select(action.select, action.into ?? "");
    } else if (action.press !== undefined) {
      await this.press(action.press);
    } else if (action.scrollTo !== undefined) {
      await this.waitForElement(action.scrollTo);
      await this.runScript(scrollScript(action.scrollTo, "smooth"));
      await sleep(SMOOTH_SCROLL_MS);
    } else if (action.waitFor !== undefined) {
      await this.waitForElement(action.waitFor);
    } else if (action.waitForGone !== undefined) {
      await this.waitForGone(action.waitForGone);
    } else if (action.expect !== undefined) {
      await this.expect(action.expect, action.text);
    } else if (action.theme !== undefined) {
      await this.setTheme(action.theme);
    } else {
      await sleep(action.wait);
    }
  }

  async boxOf(selector: string): Promise<Box | undefined> {
    const { box } = await this.evaluate(locateScript(selector), LocatedSchema);

    return box;
  }

  private async goto(path: string): Promise<void> {
    await this.navigate(new URL(path, `${this.baseUrl}/`).href);
    await this.runScript(PAGE_IS_PAINTED);
  }

  private async navigate(url: string): Promise<void> {
    const loaded = this.connection.once("Page.loadEventFired", ANY_EVENT);

    const { errorText, loaderId } = await this.connection.send(
      "Page.navigate",
      { url },
      NavigationSchema,
    );

    if (errorText) {
      throw new Error(`Could not open ${url}: ${errorText}`);
    }

    // A change of only the hash loads no new document and fires no load event.
    if (loaderId) {
      const isLoaded = await Promise.race([
        loaded.then(() => true),
        sleep(LOAD_TIMEOUT_MS, false, { ref: false }),
      ]);

      if (!isLoaded) {
        throw new Error(`${url} did not finish loading`);
      }
    }
  }

  private async click(selector: string): Promise<void> {
    await this.movePointerTo(selector);
    await sleep(PAUSE_BEFORE_CLICK_MS);

    const { x, y } = this.position;
    const button = { x, y, button: "left", clickCount: 1 };

    this.clicks.push({ time: Date.now(), x, y });
    await this.mouse("mousePressed", button);
    await sleep(BUTTON_HELD_MS);
    await this.mouse("mouseReleased", button);
  }

  private async type(text: string, selector: string): Promise<void> {
    await this.click(selector);
    await this.runScript(SELECT_FIELD_TEXT);

    if (text === "") {
      await this.press("Backspace");
    }

    for (const character of text) {
      await this.connection.run("Input.insertText", { text: character });
      await sleep(TYPING_INTERVAL_MS);
    }
  }

  private async select(optionLabel: string, selector: string): Promise<void> {
    await this.movePointerTo(selector);

    const { x, y } = this.position;
    this.clicks.push({ time: Date.now(), x, y });

    if (
      !(await this.evaluate(
        chooseOptionScript(selector, optionLabel),
        Type.Boolean(),
      ))
    ) {
      throw new Error(`${selector} has no option "${optionLabel}"`);
    }
  }

  private async press(combination: string): Promise<void> {
    const keys = combination.split("+");
    const key = keys.pop() ?? "";

    const modifiers = keys.reduce(
      (bits, name) => bits | (MODIFIERS[name] ?? 0),
      0,
    );

    const isCharacter = key.length === 1 && modifiers === 0;
    const text = key === "Enter" ? "\r" : isCharacter ? key : undefined;

    const event = {
      key: key === "Space" ? " " : key,
      code: key.length === 1 ? `Key${key.toUpperCase()}` : key,
      modifiers,
      windowsVirtualKeyCode: KEY_CODES[key] ?? key.toUpperCase().charCodeAt(0),
    };

    await this.connection.run("Input.dispatchKeyEvent", {
      ...event,
      type: text ? "keyDown" : "rawKeyDown",
      text,
    });
    await this.connection.run("Input.dispatchKeyEvent", {
      ...event,
      type: "keyUp",
    });
  }

  private async expect(selector: string, text?: string): Promise<void> {
    const located = await this.waitForElement(selector);

    if (text !== undefined && !located.text?.includes(text)) {
      throw new Error(
        `expected ${selector} to contain "${text}", but it says "${located.text}"`,
      );
    }
  }

  private async waitForGone(selector: string): Promise<void> {
    const deadline = Date.now() + ELEMENT_TIMEOUT_MS;

    while (await this.boxOf(selector)) {
      if (Date.now() > deadline) {
        throw new Error(`${selector} is still visible`);
      }

      await sleep(POLL_INTERVAL_MS);
    }
  }

  private async waitForElement(
    selector: string,
  ): Promise<{ text: string | undefined; box: Box }> {
    const deadline = Date.now() + ELEMENT_TIMEOUT_MS;
    let previous = "";

    while (true) {
      const { count, text, box } = await this.evaluate(
        locateScript(selector),
        LocatedSchema,
      );

      const current = JSON.stringify(box);

      if (box && count === 1 && current === previous) {
        return { text, box };
      }

      if (Date.now() > deadline) {
        throw new Error(
          count === 0
            ? `nothing visible matches ${selector}`
            : `${selector} matches ${count} visible elements or keeps moving; it must settle on one`,
        );
      }

      previous = current;
      await sleep(POLL_INTERVAL_MS);
    }
  }

  private async movePointerTo(selector: string): Promise<void> {
    await this.waitForElement(selector);
    await this.runScript(scrollScript(selector, "instant"));

    const { box } = await this.waitForElement(selector);
    const from = this.position;

    const to = {
      x: Math.round(box.x + box.width / 2),
      // Slightly below the middle, so the drawn pointer leaves a label readable.
      y: Math.round(box.y + box.height * POINTER_TARGET_HEIGHT_SHARE),
    };

    const distance = Math.hypot(to.x - from.x, to.y - from.y);

    const duration = Math.min(
      LONGEST_MOVE_MS,
      SHORTEST_MOVE_MS + distance * 0.5,
    );

    const startedAt = Date.now();
    let progress = 0;

    while (progress < 1) {
      progress = Math.min(1, (Date.now() - startedAt) / duration);

      const eased = progress * progress * (3 - 2 * progress);
      const x = from.x + (to.x - from.x) * eased;
      const y = from.y + (to.y - from.y) * eased;

      this.pointer.push({ time: Date.now(), x, y });
      await this.mouse("mouseMoved", { x, y });
      await sleep(POINTER_INTERVAL_MS);
    }

    this.position = to;
  }

  private async setTheme(theme: Theme): Promise<void> {
    await this.connection.run("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: theme }],
    });
  }

  private async restoreStorage(path: string): Promise<void> {
    const state = await readStorageState(path);

    await this.connection.run("Network.setCookies", {
      cookies: state.cookies ?? [],
    });

    for (const { origin, localStorage } of state.origins ?? []) {
      await this.fillLocalStorage(
        originForRun(origin, this.baseUrl),
        localStorage,
      );
    }

    await this.navigate("about:blank");
  }

  /** Stores items once, from an empty page on the origin, so the app may change them later. */
  private async fillLocalStorage(
    origin: string,
    storageItems: StoredOrigin["localStorage"],
  ): Promise<void> {
    await this.connection.run("Fetch.enable", {
      patterns: [{ urlPattern: `${origin}/*` }],
    });

    const requested = this.connection.once(
      "Fetch.requestPaused",
      PausedRequestSchema,
    );

    const navigated = this.navigate(origin);
    const { requestId } = await requested;

    await this.connection.run("Fetch.fulfillRequest", {
      requestId,
      responseCode: 200,
      responseHeaders: [{ name: "content-type", value: "text/html" }],
    });
    await navigated;
    await this.runScript(localStorageScript(storageItems));
    await this.connection.run("Fetch.disable");
  }

  private async mockRequests(mocks: Mock[]): Promise<void> {
    this.connection.on(
      "Fetch.requestPaused",
      PausedRequestSchema,
      ({ requestId, request }) => {
        const mock = mocks.find(({ url }) => matchesPattern(url, request.url));

        if (!mock) {
          this.connection.sendIgnoringErrors("Fetch.continueRequest", {
            requestId,
          });

          return;
        }

        this.connection.sendIgnoringErrors("Fetch.fulfillRequest", {
          requestId,
          responseCode: mock.status ?? DEFAULT_MOCK_STATUS,
          responseHeaders: [
            { name: "content-type", value: "application/json" },
            {
              name: "access-control-allow-origin",
              value: request.headers["Origin"] ?? "*",
            },
            { name: "access-control-allow-credentials", value: "true" },
          ],
          body: Buffer.from(JSON.stringify(mock.json)).toString("base64"),
        });
      },
    );

    await this.connection.run("Fetch.enable", {
      patterns: mocks.map(({ url }) => ({
        // Only * is a wildcard in a plan, but the browser also gives ? a meaning.
        urlPattern: url.replaceAll(/[\\?]/g, String.raw`\$&`),
      })),
    });
  }

  private async mouse(type: string, options: CommandParams): Promise<void> {
    await this.connection.run("Input.dispatchMouseEvent", {
      type,
      ...options,
    });
  }

  /** Runs a script in the page and checks its answer. */
  private async evaluate<Schema extends TSchema>(
    expression: string,
    schema: Schema,
  ): Promise<Static<Schema>> {
    const answer = await this.runScript(expression);

    return parseValue(schema, answer, "The page's answer");
  }

  private async runScript(
    expression: string,
  ): Promise<Static<typeof EvaluationSchema>["result"]["value"]> {
    const { result, exceptionDetails } = await this.connection.send(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: true,
      },
      EvaluationSchema,
    );

    if (exceptionDetails) {
      throw new Error(exceptionMessage(exceptionDetails));
    }

    return result.value;
  }
}

/** The app gets a new port on every run, so its own origin is matched by host. */
export function originForRun(origin: string, baseUrl: string): string {
  const saved = new URL(origin);
  const app = new URL(baseUrl);

  const isApp =
    saved.protocol === app.protocol && saved.hostname === app.hostname;

  return isApp ? app.origin : saved.origin;
}

export function matchesPattern(pattern: string, url: string): boolean {
  const source = pattern
    .split("*")
    .map((part) => RegExp.escape(part))
    .join(".*");

  return new RegExp(`^${source}$`).test(url);
}
