import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { agentDirectory, readState } from "./state.ts";

test("a state file written before pending removals existed loads with none", () => {
  process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "state-"));
  mkdirSync(agentDirectory("todai"), { recursive: true });
  writeFileSync(
    join(agentDirectory("todai"), "state.json"),
    JSON.stringify({
      checks: {},
      handled: { "ci:1": "2026-01-01T00:00:00.000Z" },
      attempts: {},
      queue: [],
      tabs: {},
    }),
  );

  const state = readState("todai");

  assert.deepEqual(state.pendingRemovals, []);
  assert.deepEqual(state.handled, { "ci:1": "2026-01-01T00:00:00.000Z" });
});
