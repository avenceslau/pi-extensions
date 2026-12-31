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

  const { run, rates } = command(dir);
  let report = await run("");
  assert.match(report, /Total:\s+\$1\.000 \+ 600 unpriced tokens/);
  assert.match(report, /example\/custom/);

  report = await run("daily");
  assert.match(report, /2026-01-\d\d\s+600 unpriced tokens/);

  report = await run("sessions");
  assert.match(report, /600 unpriced tokens\s+2026-01-01\s+parent/);
  assert.match(report, /\$1\.000\s+2026-01-01\s+child/);

  Object.assign(rates, { input: 10, output: 30, cacheRead: 10 });
  report = await run("");
  assert.match(report, /Total:\s+\$1\.010/);
  assert.match(report, /current model rates: 1 usage record\./);
  assert.doesNotMatch(report, /unpriced tokens/);
});

test("all spend reports include Pi usage without billing copied history twice", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-spend-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const parent = join(dir, "parent.jsonl");
  const first = new Date(2026, 11, 24, 12).toISOString();
  const second = new Date(2026, 11, 25, 12).toISOString();

  const history = [
    {
      type: "message",
      id: "a",
      timestamp: first,
      message: { role: "assistant", usage: { cost: { total: 1 } } },
    },
    {
      type: "compaction",
      id: "b",
      timestamp: first,
      usage: { cost: { total: 2 } },
    },
    {
      type: "message",
      id: "c",
      timestamp: first,
      message: { role: "toolResult" },
    },
    { type: "branch_summary", id: "d", timestamp: first },
  ];

  const sessions = [
    [{ type: "session", id: "parent", timestamp: first, cwd: dir }, ...history],
    [
      {
        type: "session",
        id: "child",
        timestamp: second,
        cwd: dir,
        parentSession: parent,
      },
      ...history,
      {
        type: "branch_summary",
        id: "e",
        timestamp: second,
        usage: { cost: { total: 4 } },
      },
      {
        type: "usage",
        id: "f",
        timestamp: second,
        kind: "cache_warm",
        usage: { cost: { total: 8 } },
      },
      {
        type: "message",
        id: "g",
        timestamp: second,
        message: { role: "toolResult", usage: { cost: { total: 16 } } },
      },
      {
        type: "custom",
        id: "h",
        timestamp: second,
        usage: { cost: { total: 32 } },
      },
    ],
  ];

  for (const entries of sessions) {
    const path = join(dir, entries[0].id + ".jsonl");
    await writeFile(
      path,
      entries.map((entry) => JSON.stringify(entry)).join("\n"),
    );
  }

  const { run } = command(dir);
  const total = await run("");
  assert.match(total, /Total:\s+\$31\.000/);
  assert.match(total, /Recorded responses:\s+1/);
  assert.match(total, /Other usage records:\s+4/);
  assert.doesNotMatch(total, /no valid cost/);

  const daily = await run("daily");
  assert.match(daily, /2026-12-24\s+\$3\.000/);
  assert.match(daily, /2026-12-25\s+\$28\.000/);

  const sessionsReport = await run("sessions");
  assert.match(sessionsReport, /\$3\.000  \S+  parent/);
  assert.match(sessionsReport, /\$28\.000  \S+  child/);
});

test("estimates standalone usage but leaves model-less tool costs unpriced", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-spend-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const timestamp = "2026-01-01T10:00:00Z";

  const usage = {
    input: 100,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 100,
    cost: { total: 0 },
  };

  const entries = [
    { type: "session", version: 3, id: "session", cwd: dir, timestamp },
    {
      type: "usage",
      id: "a",
      timestamp,
      kind: "other",
      provider: "example",
      model: "custom",
      usage,
    },
    {
      type: "message",
      id: "b",
      timestamp,
      message: { role: "toolResult", usage },
    },
  ];

  await writeFile(
    join(dir, "test.jsonl"),
    entries.map((entry) => JSON.stringify(entry)).join("\n"),
  );
  const { run, rates } = command(dir);
  rates.input = 10;
  const report = await run("");
  assert.match(report, /Total:\s+\$0\.001 \+ 100 unpriced tokens/);
  assert.match(report, /Recorded responses:\s+0/);
  assert.doesNotMatch(report, /undefined\/undefined/);
});

function command(dir: string) {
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

  return {
    rates,
    async run(mode: string) {
      report = "";
      await run(mode, ctx);

      return report;
    },
  };
}
