import assert from "node:assert/strict";
import test from "node:test";
import { startsNothing } from "./tick.ts";

test("only a repository set to queueOnly keeps its triggers in the queue", () => {
  const repositories = new Map([
    ["example.com/queued", { queueOnly: true }],
    ["example.com/worked-on", {}],
  ]);

  const kept = [
    "example.com/queued",
    "example.com/worked-on",
    "example.com/not-configured",
  ].map((repository) => startsNothing(repositories, { repository }));

  assert.deepEqual(kept, [true, false, false]);
});
