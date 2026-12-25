import assert from "node:assert/strict";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { git, pushedRepository } from "../shared/git-test-repository.ts";
import type { AuditorResult } from "./findings.ts";
import { hygieneAudit, inScope } from "./hygiene.ts";
import { snapshotPaths } from "./tracking.ts";

function repository(context: TestContext, source: string) {
  const root = pushedRepository({ "sample.ts": source });
  context.after(() => rmSync(dirname(root), { recursive: true, force: true }));

  return root;
}

async function audit(root: string, paths: string[], previous?: string) {
  const change = {
    root,
    paths,
    base: git(root, "rev-parse", "HEAD^{tree}"),
    baseDescription: "HEAD",
    current: await snapshotPaths(root, paths),
    previous,
    files: "",
    lines: 0,
    formatters: [],
  };

  const auditReport = await hygieneAudit(
    [change],
    undefined,
    new AbortController().signal,
  );

  assert.ok(auditReport.files, auditReport.results[0]?.text);

  return auditReport;
}

test("a fix round checks the edit, not upstream or the previously audited change", async (context) => {
  const root = repository(context, "const initial = 1;\n");
  const paths = ["sample.ts"];
  const file = join(root, paths[0]);
  writeFileSync(file, "const initial = 1;\nif (first) fail();\n");
  const previous = await snapshotPaths(root, paths);
  writeFileSync(file, "if (upstream) fail();\nconst initial = 1;\n");
  git(root, "commit", "-qam", "upstream");
  writeFileSync(
    file,
    "if (upstream) fail();\nconst initial = 1;\nif (first) fail();\nif (second) fail();\n",
  );
  const auditReport = await audit(root, paths, previous);
  assert.deepEqual(
    auditReport.diagnostics.map((diagnostic) => [
      diagnostic.rule,
      diagnostic.line,
    ]),
    [["code-restraint/same-line-body", 4]],
  );
});

test("a rename does not introduce old findings even with rename detection disabled locally", async (context) => {
  const root = repository(context, "if (ready) finish();\n");
  git(root, "config", "diff.renames", "false");
  renameSync(join(root, "sample.ts"), join(root, "new file.ts"));
  const auditReport = await audit(root, ["sample.ts", "new file.ts"]);
  assert.deepEqual(auditReport.diagnostics, []);
});

test("editing the initializer leaves the old name alone but still checks a new binding", async (context) => {
  const root = repository(context, "const xy = getFirst();\n");
  writeFileSync(
    join(root, "sample.ts"),
    "const xy = getNext(); const zz = getLast();\n",
  );
  const auditReport = await audit(root, ["sample.ts"]);
  assert.deepEqual(
    auditReport.diagnostics
      .filter((diagnostic) => diagnostic.rule === "code-restraint/short-name")
      .map((diagnostic) => diagnostic.message),
    ["`zz` is too short to say what it holds."],
  );
});

test("style reports retain spans overlapping edits and drop findings in unrelated code", () => {
  const finding = {
    id: "1",
    file: "sample.ts",
    line: 1,
    severity: "medium",
    rule: "branching",
    claim: "old",
    fix: "simplify",
  };

  const review: AuditorResult = {
    source: "refactor-review",
    idPrefix: "R",
    title: "Refactor",
    ok: true,
    text: "",
    report: {
      clean: false,
      findings: [finding, { ...finding, id: "2", endLine: 4, claim: "new" }],
    },
  };

  const files = [
    {
      path: "sample.ts",
      status: "M" as const,
      added: new Set([3]),
      changedLines: 1,
    },
  ];

  assert.deepEqual(
    inScope(review, files).report?.findings.map((finding) => finding.claim),
    ["new"],
  );
  assert.equal(inScope(review, []).report?.clean, true);
  assert.equal(inScope(review, undefined), review);
});
