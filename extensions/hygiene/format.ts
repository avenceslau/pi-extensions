import type { HygieneDiagnostic, LintResult, Severity } from "./lint.ts";

const SEVERITIES: Severity[] = ["error", "warning", "info"];

function location(diagnostic: HygieneDiagnostic): string {
  const column = diagnostic.column ? `:${diagnostic.column}` : "";
  const end = diagnostic.endLine ? `-${diagnostic.endLine}` : "";

  return `${diagnostic.file}:${diagnostic.line}${column}${end}`;
}

function formatDiagnostic(diagnostic: HygieneDiagnostic): string {
  const probability =
    diagnostic.probability === undefined ? "" : ` (${diagnostic.probability})`;

  return [
    `${location(diagnostic)} ${diagnostic.severity} ${diagnostic.rule}${probability}: ${diagnostic.message}`,
    `  fix: ${diagnostic.fix}`,
  ].join("\n");
}

// Drops the least severe diagnostics once the formatted ones would pass maxChars, and adds a notice counting them.
export function limitDiagnostics(
  result: LintResult,
  maxChars: number,
): LintResult {
  const bySeverity = SEVERITIES.flatMap((severity) =>
    result.diagnostics.filter((diagnostic) => diagnostic.severity === severity),
  );

  const kept = new Set<HygieneDiagnostic>();
  let chars = 0;

  for (const diagnostic of bySeverity) {
    chars += formatDiagnostic(diagnostic).length + 1;

    if (chars > maxChars) {
      break;
    }

    kept.add(diagnostic);
  }

  const omitted = bySeverity.slice(kept.size);

  if (omitted.length === 0) {
    return result;
  }

  const counts = SEVERITIES.map((severity) => {
    const count = omitted.filter(
      (diagnostic) => diagnostic.severity === severity,
    ).length;

    return `${count} ${severity}`;
  }).join(", ");

  return {
    ...result,
    diagnostics: result.diagnostics.filter((diagnostic) =>
      kept.has(diagnostic),
    ),
    notices: [
      ...result.notices,
      `${omitted.length} of ${bySeverity.length} diagnostics are not shown (${counts}). Lint fewer files with paths to see them.`,
    ],
  };
}

export function formatReport(result: LintResult): string {
  const lines = result.diagnostics.map(formatDiagnostic);

  if (result.diagnostics.length === 0) {
    lines.push("No hygiene diagnostics.");
  }

  const stale = result.comments.filter(
    (comment) => comment.change === "stale",
  ).length;

  if (result.comments.length > 0) {
    lines.push(
      `Comments: ${result.comments.length - stale} added and ${stale} unchanged next to edited code are left to the post-change audit's comment-review agent.`,
    );
  }

  const scores = Object.entries(result.scores)
    .map(([category, score]) => `${category} ${score}`)
    .join(", ");

  const { stats } = result;
  lines.push(
    `Scores: ${scores}`,
    `Checked ${stats.files} files, ${stats.addedLines} added lines; Clef ${result.clef}, ${stats.clefCalls} calls, ${stats.cacheHits} of ${stats.questions} answers cached.`,
    ...result.notices.map((notice) => `Note: ${notice}`),
  );

  return lines.join("\n");
}
