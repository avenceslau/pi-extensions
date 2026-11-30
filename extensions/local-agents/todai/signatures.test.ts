import assert from "node:assert/strict";
import test from "node:test";
import { causeKey, errorSignature, jobFamily, logLines } from "./signatures.ts";

test("the signature is the first error near the end, without run-specific numbers", () => {
  const first = logLines(
    [
      "\u001b[32;1m$ pnpm test\u001b[0;m",
      "section_start:1764200000:step_script\r\u001b[0K running",
      " FAIL  src/queue.test.ts > drains 120 messages in 35ms",
      "2026-11-27T01:05:11.123456Z 01O AssertionError: expected 119 to be 120",
      "2026-11-27T01:05:11.123456Z 00O [collapsed=true]Uploading artifacts for failed job",
      "2026-11-27T01:05:11.123456Z 00O ERROR: Job failed: exit code 1",
    ].join("\n"),
  );

  const second = logLines(
    [
      "2026-11-27T00:55:36.1234567Z  FAIL  src/queue.test.ts > drains 120 messages in 41ms",
      "2026-11-27T00:55:36.1234567Z AssertionError: expected 118 to be 120",
      "2026-11-27T00:55:37.0000000Z ##[error]Process completed with exit code 1.",
    ].join("\n"),
  );

  assert.deepEqual(errorSignature(first), {
    text: "FAIL  src/queue.test.ts > drains <n> messages in <n>ms",
    fromErrorLine: true,
  });
  assert.deepEqual(errorSignature(second), errorSignature(first));
});

test("a log without an error line falls back to its last line", () => {
  assert.deepEqual(
    errorSignature(logLines("step one\nKilled at commit 4f9c2a1b\n")),
    {
      text: "Killed at commit <hash>",
      fromErrorLine: false,
    },
  );
});

const FAILING_TEST = [
  "@repo/norns-experiments:test:  FAIL  upgrade/orders.test.ts > a sleeping order survives a runtime replacement",
  "ERROR: Job failed: exit code 1",
].join("\n");

test("the same failing test in differently sharded jobs is one cause", () => {
  const signature = errorSignature(logLines(FAILING_TEST));

  const causes = [
    "test shard 9: @repo/farfetchd @repo/flight +15 more",
    "test shard 9: @repo/garcon @repo/gatekeeper +11 more",
    "test @repo/norns-experiments",
  ].map((job) => causeKey("git/repo", job, signature));

  assert.equal(new Set(causes).size, 1);
});

test("quoted names do not split one failure into several", () => {
  const [first, second] = ["Workflow Crons", "Cron Migration"].map((name) =>
    errorSignature(
      logLines(
        `level=error msg="Failed to update dashboard '${name}': received response: 412 Precondition Failed"`,
      ),
    ),
  );

  assert.deepEqual(first, second);
});

test("a signature without an error line stays with its job family", () => {
  const signature = errorSignature(
    logLines("ERROR: Job failed: exit status 1"),
  );

  assert.equal(signature.fromErrorLine, false);
  assert.notEqual(
    causeKey("git/repo", "tenet-check", signature),
    causeKey("git/repo", "rust-format", signature),
  );
  assert.equal(
    causeKey("git/repo", "test shard 3: @repo/a +2 more", signature),
    causeKey("git/repo", "test shard 9: @repo/b @repo/c", signature),
  );
  assert.equal(
    jobFamily("test shard 9: @repo/a @repo/b +9 more"),
    "test shard <n>:",
  );
});
