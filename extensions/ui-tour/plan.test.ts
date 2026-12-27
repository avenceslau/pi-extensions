import assert from "node:assert/strict";
import test from "node:test";
import { parsePlan } from "./plan.ts";

function planWith(action: Record<string, string>): string {
  return JSON.stringify({
    title: "Title",
    steps: [{ title: "Step", caption: "Look here", actions: [action] }],
  });
}

test("a plan with one action per entry is accepted", () => {
  const plan = parsePlan(planWith({ click: "#save", only: "after" }));

  assert.deepEqual(plan.steps[0]?.actions, [{ click: "#save", only: "after" }]);
});

test("an action must name exactly one thing to do", () => {
  assert.throws(
    () => parsePlan(planWith({ click: "#save", goto: "/" })),
    /step 1, action 1 needs exactly one of/,
  );
  assert.throws(
    () => parsePlan(planWith({ only: "after" })),
    /step 1, action 1 needs exactly one of/,
  );
});

test("typing needs a field", () => {
  assert.throws(
    () => parsePlan(planWith({ type: "Acme" })),
    /"type" needs "into"/,
  );
});

test("a misspelled key is reported with its place", () => {
  assert.throws(() => parsePlan(planWith({ clik: "#save" })), /steps\/0/);
});

test("a caption is required", () => {
  const plan = { title: "Title", steps: [{ title: "Step", actions: [] }] };

  assert.throws(() => parsePlan(JSON.stringify(plan)), /caption/);
});
