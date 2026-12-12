import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { formatterFailureReason, formatterRuns } from "./formatters.ts";

function createRepo(
  context: TestContext,
  files: Record<string, string>,
): string {
  const root = mkdtempSync(join(tmpdir(), "post-change-audit-formatters-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));

  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = join(root, relativePath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  }

  return root;
}

async function assertRustfmtRuns(
  context: TestContext,
  files: Record<string, string>,
  paths: string[],
  expectedEditionArgs: string[][],
): Promise<void> {
  const root = createRepo(context, files);
  const runs = await formatterRuns(root, paths);

  assert.deepEqual(
    runs,
    expectedEditionArgs.map((args) => ({
      name: "rustfmt",
      command: "rustfmt",
      args,
    })),
  );
}

test("resolves edition from [package] in a single-crate repository", async (context) => {
  await assertRustfmtRuns(
    context,
    {
      "Cargo.toml": '[package]\nname = "demo"\nedition = "2024"\n',
      "src/lib.rs": "pub fn f() {}\n",
    },
    ["src/lib.rs"],
    [["--edition", "2024", "src/lib.rs"]],
  );
});

test("resolves member crate edition inside a Cargo virtual workspace", async (context) => {
  await assertRustfmtRuns(
    context,
    {
      "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n',
      "crates/app/Cargo.toml": '[package]\nname = "app"\nedition = "2024"\n',
      "crates/app/src/main.rs": "fn main() {}\n",
    },
    ["crates/app/src/main.rs"],
    [["--edition", "2024", "crates/app/src/main.rs"]],
  );
});

test("groups mixed-edition workspace members into separate rustfmt runs", async (context) => {
  await assertRustfmtRuns(
    context,
    {
      "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n',
      "crates/legacy/Cargo.toml":
        '[package]\nname = "legacy"\nedition = "2021"\n',
      "crates/legacy/src/lib.rs": "pub fn legacy() {}\n",
      "crates/modern/Cargo.toml":
        '[package]\nname = "modern"\nedition = "2024"\n',
      "crates/modern/src/lib.rs": "pub fn modern() {}\n",
      "crates/modern/src/util.rs": "pub fn util() {}\n",
    },
    [
      "crates/legacy/src/lib.rs",
      "crates/modern/src/lib.rs",
      "crates/modern/src/util.rs",
    ],
    [
      ["--edition", "2021", "crates/legacy/src/lib.rs"],
      [
        "--edition",
        "2024",
        "crates/modern/src/lib.rs",
        "crates/modern/src/util.rs",
      ],
    ],
  );
});

test("inherits workspace package edition via dotted and inline workspace syntax", async (context) => {
  await assertRustfmtRuns(
    context,
    {
      "Cargo.toml": [
        "[workspace]",
        'members = ["crates/*"]',
        "",
        "[workspace.package]",
        'edition = "2024"',
        "",
      ].join("\n"),
      "crates/dotted/Cargo.toml":
        '[package]\nname = "dotted"\nedition.workspace = true\n',
      "crates/dotted/src/lib.rs": "pub fn a() {}\n",
      "crates/inline/Cargo.toml":
        '[package]\nname = "inline"\nedition = { workspace = true }\n',
      "crates/inline/src/lib.rs": "pub fn b() {}\n",
    },
    ["crates/dotted/src/lib.rs", "crates/inline/src/lib.rs"],
    [
      [
        "--edition",
        "2024",
        "crates/dotted/src/lib.rs",
        "crates/inline/src/lib.rs",
      ],
    ],
  );
});

test("inherits workspace package edition when [workspace] and [package] share Cargo.toml", async (context) => {
  await assertRustfmtRuns(
    context,
    {
      "Cargo.toml": [
        "[workspace]",
        'members = ["crates/*"]',
        "",
        "[workspace.package]",
        'edition = "2024"',
        "",
        "[package]",
        'name = "root-crate"',
        "edition.workspace = true",
        "",
      ].join("\n"),
      "src/lib.rs": "pub fn root() {}\n",
    },
    ["src/lib.rs"],
    [["--edition", "2024", "src/lib.rs"]],
  );
});

test("falls back to 2021 when no Cargo.toml or no edition is present", async (context) => {
  await assertRustfmtRuns(
    context,
    {
      "src/lib.rs": "pub fn standalone() {}\n",
    },
    ["src/lib.rs"],
    [["--edition", "2021", "src/lib.rs"]],
  );

  await assertRustfmtRuns(
    context,
    {
      "Cargo.toml": [
        "[workspace]",
        'members = ["crates/*"]',
        "",
        "[workspace.package]",
        'edition = "2024"',
        "",
      ].join("\n"),
      "crates/unspecified/Cargo.toml": '[package]\nname = "unspecified"\n',
      "crates/unspecified/src/lib.rs": "pub fn unspecified() {}\n",
    },
    ["crates/unspecified/src/lib.rs"],
    [["--edition", "2021", "crates/unspecified/src/lib.rs"]],
  );
});

test("ignores edition keys outside [package] and [workspace.package]", async (context) => {
  await assertRustfmtRuns(
    context,
    {
      "Cargo.toml": [
        "[package]",
        'name = "demo"',
        "",
        "[package.metadata]",
        'edition = "2018"',
        "",
        "[dependencies]",
        'edition = "2024"',
        "",
        "[[bin]]",
        'name = "tool"',
        'edition = "2024"',
        "",
      ].join("\n"),
      "src/lib.rs": "pub fn demo() {}\n",
    },
    ["src/lib.rs"],
    [["--edition", "2021", "src/lib.rs"]],
  );
});

test("summarizes formatter failures to a single bounded line", () => {
  assert.equal(
    formatterFailureReason(
      Object.assign(new Error("spawn rustfmt ENOENT"), { code: "ENOENT" }),
    ),
    "it is not installed",
  );

  assert.equal(
    formatterFailureReason(
      Object.assign(new Error("Command failed: rustfmt ..."), {
        code: 1,
        stderr: [
          "",
          "  error: let chains are only allowed in Rust 2024 or later  ",
          " --> src/lib.rs:2:8",
          "  |",
          "2 |     if let Some(a) = x && let Some(b) = y {",
        ].join("\n"),
      }),
    ),
    "error: let chains are only allowed in Rust 2024 or later",
  );

  assert.equal(
    formatterFailureReason({
      stderr: "",
      stdout: "\nformatter printed failure to stdout\nsecond line",
    }),
    "formatter printed failure to stdout",
  );

  assert.equal(
    formatterFailureReason({
      killed: true,
      stderr: "",
      stdout: "",
      message: "Command failed: rustfmt",
    }),
    "it timed out",
  );

  const longReason = formatterFailureReason({
    stderr: `error: ${"x".repeat(300)}\nsecond line`,
  });

  assert.equal(longReason.length, 160);
  assert.ok(longReason.endsWith("..."));
});
