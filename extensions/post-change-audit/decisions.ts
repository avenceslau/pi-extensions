import { createHash } from "node:crypto";
import { TRAITS } from "../hygiene/traits.ts";
import type { Diagnostic, LedgerEntry } from "./findings.ts";
import { git } from "./git.ts";
import type { RepoChange } from "./tracking.ts";

const MAX_PROMPT_DECISIONS = 30;

export class AuditDecisions {
  private readonly declined = new Set<string>();
  readonly recent: LedgerEntry[] = [];

  unsettled(
    report: { diagnostics: Diagnostic[]; unstructured: boolean },
    keys: Map<string, string>,
  ) {
    const remaining = report.diagnostics.filter((diagnostic) => {
      const key = keys.get(diagnostic.id);

      return !key || !this.declined.has(key);
    });

    return {
      diagnostics: remaining,
      hasFindings: remaining.length > 0 || report.unstructured,
    };
  }

  record(entry: LedgerEntry): void {
    if (
      entry.decision === "fixed" &&
      entry.reason === "no decision was recorded"
    ) {
      return;
    }

    if (entry.fingerprint) {
      if (entry.decision === "declined") {
        this.declined.add(entry.fingerprint);
      } else {
        this.declined.delete(entry.fingerprint);
      }
    }

    this.recent.push(entry);

    if (this.recent.length > MAX_PROMPT_DECISIONS) {
      this.recent.shift();
    }
  }
}

function fingerprint(
  root: string,
  lines: string[],
  diagnostic: Diagnostic,
): string | undefined {
  const { file, line, column, endLine = line, rule } = diagnostic;

  if (
    !Number.isInteger(line) ||
    !Number.isInteger(endLine) ||
    line < 1 ||
    endLine < line ||
    endLine > lines.length
  ) {
    return undefined;
  }

  // Include adjacent code, but not absolute positions, so inserting lines above a finding does not reopen it.
  const firstIndex = line - 1;
  const context = lines.slice(Math.max(0, firstIndex - 1), endLine + 1);

  const trait = TRAITS.get(rule);

  const claim =
    trait?.check === "clef"
      ? diagnostic.message
          .replace(/\s*\(\w+ [01]\.\d{2}\)$/, "")
          .replace(/\blines? \d+(?:-\d+)?\b/g, "line")
      : diagnostic.message;

  return createHash("sha256")
    .update(
      JSON.stringify([
        root,
        file,
        rule,
        trait?.version,
        column,
        endLine - line,
        claim,
        context,
      ]),
    )
    .digest("hex");
}

async function readSnapshotFile(
  change: RepoChange,
  file: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const source = await git(change.root, ["show", `${change.current}:${file}`], {
    untrimmed: true,
    signal,
  }).catch((error: Error) => {
    signal.throwIfAborted();

    if (
      /fatal: path .* (does not exist in|exists on disk, but not in)/.test(
        error.message,
      )
    ) {
      return undefined;
    }

    throw new Error(
      `Failed to read audit snapshot for ${file}: ${error.message}`,
      { cause: error },
    );
  });

  signal.throwIfAborted();
  return source;
}

export async function decisionKeys(
  changes: RepoChange[],
  diagnostics: Diagnostic[],
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const keys = new Map<string, string>();
  const files = new Map<string, Diagnostic[]>();

  for (const diagnostic of diagnostics) {
    const entries = files.get(diagnostic.file) ?? [];
    entries.push(diagnostic);
    files.set(diagnostic.file, entries);
  }

  for (const [file, findings] of files) {
    const owners = changes.filter(
      (change) => change.paths.length === 0 || change.paths.includes(file),
    );

    if (owners.length !== 1) {
      continue;
    }

    const [change] = owners;

    const source = await readSnapshotFile(change, file, signal);

    if (source === undefined) {
      continue;
    }

    const lines = source.split("\n");
    const seen = new Map<string, string>();

    for (const finding of findings) {
      const key = fingerprint(change.root, lines, finding);

      if (!key) {
        continue;
      }

      const other = seen.get(key);

      if (other !== undefined) {
        keys.delete(other);
        continue;
      }

      seen.set(key, finding.id);
      keys.set(finding.id, key);
    }
  }

  return keys;
}
