import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { extractCause, matchKnownCause } from "./causes.ts";
import { causeKey, errorSignature } from "./signatures.ts";

type Reply = () => object;

async function model(reply: Reply): Promise<{ url: string; server: Server }> {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(reply()));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  // SAFETY: a server listening on a TCP port reports an AddressInfo.
  const { port } = server.address() as AddressInfo;

  return { url: `http://127.0.0.1:${port}/run`, server };
}

const LINES = [
  "@repo/x:test:  FAIL  upgrade/orders.test.ts > a sleeping order survives",
  "ERROR: Job failed: exit code 1",
];

function answer(value: string | null, confidence: number, pNull = 0.01) {
  return { value, confidence, p_null: pNull };
}

test("a confidently extracted failing test names the cause, whatever the job", async () => {
  const { url, server } = await model(() => ({
    answers: {
      failing_test: answer(
        "upgrade/orders.test.ts > a sleeping order survives",
        0.98,
      ),
      cause_line: answer("AssertionError: expected 1 to be 2", 0.9),
      error_code: answer(null, 0.1, 0.9),
    },
  }));

  try {
    const signature = errorSignature(LINES);

    const shard = await extractCause(
      { url },
      "repo",
      "test shard 9: @repo/a",
      LINES,
      signature,
    );

    const own = await extractCause(
      { url },
      "repo",
      "test @repo/x",
      LINES,
      signature,
    );

    assert.equal(shard.key, own.key);
    assert.match(shard.description, /failing test upgrade\/orders\.test\.ts/);
  } finally {
    server.close();
  }
});

test("unsure answers fall back to the error signature", async () => {
  const { url, server } = await model(() => ({
    answers: {
      failing_test: answer(null, 0.2, 0.95),
      cause_line: answer("agent: script finished exit_code=1", 0.4),
      error_code: answer(null, 0.1, 0.9),
    },
  }));

  try {
    const signature = errorSignature(LINES);

    const cause = await extractCause(
      { url },
      "repo",
      "tenet-check",
      LINES,
      signature,
    );

    assert.equal(cause.key, causeKey("repo", "tenet-check", signature));
  } finally {
    server.close();
  }
});

test("Clef merges a new cause into the known one it is sure about, and only then", async () => {
  const known = [
    {
      key: "repo:a",
      description: "ERR_PNPM_META_FETCH_FAIL",
      jobName: "rust-format",
    },
    {
      key: "repo:b",
      description: "TS2554 in worker-target.ts",
      jobName: "check-types-run",
    },
  ];

  const failure = {
    key: "repo:new",
    description: "ERR_PNPM_TARBALL_HTTP_STATUS 401",
    jobName: "test @repo/config-service",
  };

  for (const [score, expected] of [
    [0.91, "repo:a"],
    [0.6, undefined],
  ] as const) {
    const { url, server } = await model(() => ({
      answers: {
        cause_0: { noul: score },
        cause_1: { noul: 0.02 },
      },
    }));

    try {
      const match = await matchKnownCause({ url }, failure, LINES, known);

      assert.equal(match?.cause.key, expected);
    } finally {
      server.close();
    }
  }
});

test("without Clef or known causes nothing is merged", async () => {
  const failure = { key: "repo:new", description: "x", jobName: "job" };

  assert.equal(await matchKnownCause(undefined, failure, LINES, []), undefined);
});
