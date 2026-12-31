import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  ExtensionCommandContext,
  RegisteredCommand,
} from "@earendil-works/pi-coding-agent";
import spend from "./index.ts";

test("spend reports unpriced tokens and estimates them once rates are available", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-spend-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const header = {
    type: "session",
    version: 3,
    id: "parent",
    cwd: dir,
    timestamp: "2026-01-01T10:00:00Z",
  };

  const usage = {
    input: 100,
    output: 200,
    cacheRead: 300,
    cacheWrite: 0,
    totalTokens: 600,
    cost: { total: 0, totalFromProvider: false },
  };

  const response = {
    type: "message",
    id: "first",
    timestamp: "2026-01-01T12:00:00Z",
    message: {
      role: "assistant",
      provider: "example",
      model: "custom",
      content: [],
      usage,
    },
  };

  const parent = join(dir, "parent.jsonl");
  await writeFile(
    parent,
    [header, response].map((e) => JSON.stringify(e)).join("\n"),
  );

  const child = [
    { ...header, id: "child", parentSession: parent },
    response,
    ...[{ total: 1 }, { total: 0, totalFromProvider: true }].map(
      (cost, index) => ({
        ...response,
        id: `child-${index}`,
        timestamp: "2026-01-02T12:00:00Z",
        message: { ...response.message, usage: { ...usage, cost } },
      }),
    ),
  ];

  await writeFile(
    join(dir, "child.jsonl"),
    child.map((e) => JSON.stringify(e)).join("\n"),
  );

  let run!: RegisteredCommand["handler"];
  let report = "";

  spend({
    registerEntryRenderer() {},
    registerCommand(_name, command) {
      run = command.handler;
    },
    appendEntry(_type, data) {
      report = JSON.stringify(data);
    },
  });

  const rates = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };

  const ctx = {
    sessionManager: {
      usesDefaultSessionDir: () => false,
      getSessionDir: () => dir,
    },
    ui: { setStatus() {}, notify: assert.fail },
    modelRegistry: {
      find(provider: string, model: string) {
        assert.equal(provider, "example");
        assert.equal(model, "custom");

        return { cost: rates };
      },
    },
  } as unknown as ExtensionCommandContext;

  await run("", ctx);
  assert.match(report, /Total:\s+\$1\.000 \+ 600 unpriced tokens/);
  assert.match(report, /example\/custom/);

  await run("daily", ctx);
  assert.match(report, /2026-01-\d\d\s+600 unpriced tokens/);

  await run("sessions", ctx);
  assert.match(report, /600 unpriced tokens\s+2026-01-01\s+parent/);
  assert.match(report, /\$1\.000\s+2026-01-01\s+child/);

  Object.assign(rates, { input: 10, output: 30, cacheRead: 10 });
  await run("", ctx);
  assert.match(report, /Total:\s+\$1\.010/);
  assert.match(report, /current model rates: 1 response\./);
  assert.doesNotMatch(report, /unpriced tokens/);
});
