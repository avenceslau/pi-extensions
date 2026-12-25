import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { git, pushedRepository } from "../shared/git-test-repository.ts";
import { AuditDecisions, decisionKeys } from "./decisions.ts";
import type { Diagnostic, LedgerEntry } from "./findings.ts";
import { snapshotPaths } from "./tracking.ts";

const diagnostic: Diagnostic = {
  id: "CR1",
  file: "example.ts",
  line: 3,
  rule: "code-restraint/one-use-helper",
  severity: "warning",
  message: "Only called once on line 3 (score 0.80)",
};

const decline: LedgerEntry = {
  id: diagnostic.id,
  file: diagnostic.file,
  decision: "declined",
  claim: diagnostic.message,
  reason: "Boundary adapter",
};

const source = "// example\nexport function read() {\n  return parse();\n}\n";

function repository(context: TestContext) {
  const root = pushedRepository({ [diagnostic.file]: source });
  context.after(() => rmSync(dirname(root), { recursive: true, force: true }));

  return {
    root,
    base: git(root, "rev-parse", "HEAD^{tree}"),
    current: git(root, "rev-parse", "HEAD^{tree}"),
    baseDescription: "HEAD",
    files: "",
    paths: [diagnostic.file],
    lines: 4,
    formatters: [],
  };
}

test("an explicit decline survives line and score drift beyond the prompt window", async (context) => {
  const change = repository(context);
  const signal = new AbortController().signal;
  const keys = await decisionKeys([change], [diagnostic], signal);
  const fingerprint = keys.get(diagnostic.id);
  assert.ok(fingerprint);

  const ledger = new AuditDecisions();
  ledger.record({ ...decline, fingerprint });

  for (let index = 0; index < 40; index++) {
    ledger.record({ ...decline, id: `HR${index}` });
  }

  assert.equal(ledger.recent.length, 30);

  writeFileSync(join(change.root, diagnostic.file), "\n" + source);
  change.current = await snapshotPaths(change.root, change.paths);

  const shifted = {
    ...diagnostic,
    id: "CR9",
    line: 4,
    message: "Only called once on line 4 (score 0.93)",
  };

  const next = await decisionKeys([change], [shifted], signal);
  assert.deepEqual(ledger.unsettled([], [shifted], next), {
    diagnostics: [],
    hasFindings: false,
  });

  ledger.record({ ...decline, decision: "fixed", fingerprint });
  assert.deepEqual(ledger.unsettled([], [shifted], next).diagnostics, [
    shifted,
  ]);
});

test("new code, claim, rule or repository must be judged again", async (context) => {
  const change = repository(context);
  const signal = new AbortController().signal;
  const original = await decisionKeys([change], [diagnostic], signal);
  const fingerprint = original.get(diagnostic.id);
  assert.ok(fingerprint);

  const modified = [
    { ...diagnostic, id: "CR2", rule: "code-restraint/trivial-wrapper" },
    { ...diagnostic, id: "CR3", message: "Other evidence" },
  ];

  const keys = await decisionKeys([change], modified, signal);
  assert.equal(keys.size, 2);
  assert.ok(![...keys.values()].includes(fingerprint));

  const other = repository(context);
  const differentRoot = await decisionKeys([other], [diagnostic], signal);
  assert.notEqual(differentRoot.get(diagnostic.id), fingerprint);
  const ambiguous = await decisionKeys([change, other], [diagnostic], signal);
  assert.equal(ambiguous.size, 0);

  writeFileSync(
    join(change.root, diagnostic.file),
    source.replace("parse()", "decode()"),
  );
  change.current = await snapshotPaths(change.root, change.paths);
  const changed = await decisionKeys([change], [diagnostic], signal);
  assert.ok(changed.has(diagnostic.id));
  assert.notEqual(changed.get(diagnostic.id), fingerprint);
});

test("unanswered and legacy entries never suppress a diagnostic or unstructured report", () => {
  const ledger = new AuditDecisions();
  const keys = new Map([[diagnostic.id, "subject"]]);
  ledger.record({
    ...decline,
    decision: "fixed",
    reason: "no decision was recorded",
  });
  assert.equal(ledger.recent.length, 0);
  ledger.record(decline);
  assert.equal(ledger.unsettled([], [diagnostic], keys).hasFindings, true);
  ledger.record({ ...decline, fingerprint: "subject" });

  const other = {
    source: "other",
    idPrefix: "A",
    title: "other",
    text: "check this",
    ok: true,
  };

  const result = ledger.unsettled([other], [diagnostic], keys);
  assert.equal(result.hasFindings, true);
  assert.deepEqual(result.diagnostics, []);
});
