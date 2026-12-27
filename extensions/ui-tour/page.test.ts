import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { findBrowser, launchHeadlessBrowser } from "./browser.ts";
import { originForRun, Page } from "./page.ts";
import type { Settings } from "./plan.ts";

const VIEWPORT = { width: 640, height: 400 };

const HTML = `<input id="name" value="Acme"
    oninput="document.querySelector('#typed').textContent = '[' + this.value + ']'">
  <p id="typed"></p><p id="clock"></p>
  <p id="theme"></p><p id="mocked"></p><p id="passed"></p>
  <script>
    document.querySelector("#theme").textContent = localStorage.getItem("theme");
    localStorage.setItem("theme", "changed by the app");
    const show = async (id, url) => {
      const response = await fetch(url);
      document.querySelector(id).textContent = await response.text();
    };
    show("#mocked", "/api?q=1");
    show("#passed", "/apiXq=1");
    const first = Date.now();
    setTimeout(() => requestAnimationFrame(() => {
      const isFixed = Date.now() === first;
      document.querySelector("#clock").textContent = new Date().toISOString() + isFixed;
    }), 50);
  </script>`;

async function openPage(
  context: TestContext,
  settings: Partial<Settings>,
): Promise<Page> {
  const server = createServer((request, response) => {
    const isApi = request.url?.startsWith("/api");
    response.setHeader("content-type", isApi ? "text/plain" : "text/html");
    response.end(isApi ? "from the server" : HTML);
  });

  await new Promise<void>((resolve) => server.listen(0, resolve));

  const browser = await launchHeadlessBrowser(await findBrowser(), VIEWPORT);

  context.after(async () => {
    await browser.close();
    server.closeAllConnections();
    server.close();
  });

  // SAFETY: a server listening on a TCP port reports an address, not a pipe name.
  const { port } = server.address() as AddressInfo;

  // SAFETY: Page.open reads only these settings and the ones passed in.
  return Page.open(browser.connection, `http://localhost:${port}`, {
    viewport: VIEWPORT,
    theme: "light",
    now: null,
    mocks: [],
    ...settings,
  } as Settings);
}

test("saved storage reaches the app on a new port, once", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "ui-tour-page-"));
  context.after(() => rm(directory, { recursive: true, force: true }));

  const storageState = join(directory, "state.json");
  await writeFile(
    storageState,
    JSON.stringify({
      origins: [
        {
          origin: "http://localhost:3000",
          localStorage: [{ name: "theme", value: "saved" }],
        },
      ],
    }),
  );

  const page = await openPage(context, { storageState });

  await page.perform({ goto: "/" });
  await page.perform({ expect: "#theme", text: "saved" });
  await page.perform({ goto: "/" });
  await page.perform({ expect: "#theme", text: "changed by the app" });
});

test("a question mark in a mock is not a wildcard", async (context) => {
  const page = await openPage(context, {
    mocks: [{ url: "*/api?q=1", json: "from the mock" }],
  });

  await page.perform({ goto: "/" });
  await page.perform({ expect: "#mocked", text: "from the mock" });
  await page.perform({ expect: "#passed", text: "from the server" });
});

test("typing nothing clears a field", async (context) => {
  const page = await openPage(context, {});

  await page.perform({ goto: "/" });
  await page.perform({ type: "", into: "#name" });
  await page.perform({ expect: "#typed", text: "[]" });
});

test("the page's date stands still while its timers and animations run", async (context) => {
  const page = await openPage(context, { now: "2026-01-15T10:00:00Z" });

  await page.perform({ goto: "/" });
  await page.perform({
    expect: "#clock",
    text: "2026-01-15T10:00:00.000Ztrue",
  });
});

test("a storage file of another shape is refused", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "ui-tour-page-"));
  context.after(() => rm(directory, { recursive: true, force: true }));

  const storageState = join(directory, "state.json");
  await writeFile(storageState, JSON.stringify({ origins: [{ origin: 1 }] }));

  await assert.rejects(openPage(context, { storageState }), /is not valid/);
});

test("only the app's own host moves to the new port", () => {
  const app = "http://localhost:51234";

  assert.equal(originForRun("http://localhost:3000", app), app);
  assert.equal(
    originForRun("https://login.example.com", app),
    "https://login.example.com",
  );
});
