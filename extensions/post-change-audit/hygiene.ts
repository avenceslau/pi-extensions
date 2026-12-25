import { parseDiff, type ChangedFile } from "../hygiene/diff.ts";
import {
  lint,
  type HygieneDiagnostic,
  type LintResult,
} from "../hygiene/lint.ts";
import type { ClefConfig } from "../shared/config.ts";
import type { ReviewedComment } from "./comment-review.ts";
import type { AuditorResult, FindingsReport } from "./findings.ts";
import { git, LITERAL_PATHSPECS } from "./git.ts";
import type { RepoChange } from "./tracking.ts";

const FINDING_SEVERITIES = {
  error: "high",
  warning: "medium",
  info: "low",
} as const;

const REFACTOR_RULE = /^refactor\//;

// A reviewer finding whose rule names one of these families repeats a hygiene finding of the family on the same lines.
const REPEAT_FAMILIES = [
  {
    reviewerRule:
      /nest|tangl|cognitive|complex|responsibilit|long (?:function|method)/i,
    hygieneRules: new Set([
      "refactor/tangled-branching",
      "refactor/mixed-responsibilities",
      "code-restraint/deep-nesting",
    ]),
  },
  {
    reviewerRule: /duplicat|repeated|copied|copy-paste/i,
    hygieneRules: new Set(["refactor/duplication"]),
  },
];

const COMMENT_FAMILY = /comment/i;

export interface HygieneAudit {
  // Code-restraint rules as CR1, CR2, ..., and refactor rules as HR1, HR2, ...
  results: AuditorResult[];
  files?: ChangedFile[];
  diagnostics: HygieneDiagnostic[];
  // For comment-review, which judges every comment hygiene found.
  comments: ReviewedComment[];
  // False when a Clef call failed (or the linter did), so some judgment rules did not run.
  clefReachable: boolean;
}

interface Span {
  file: string;
  line: number;
  endLine: number;
}

async function auditFiles(
  change: RepoChange,
  signal: AbortSignal,
): Promise<ChangedFile[]> {
  async function diff(from: string) {
    const patch = await git(
      change.root,
      [
        "diff",
        "--find-renames",
        "--no-color",
        "--no-ext-diff",
        from,
        change.current,
        "--",
        ...change.paths,
      ],
      { env: LITERAL_PATHSPECS, signal, untrimmed: true },
    );

    return parseDiff(patch);
  }

  const files = await diff(change.previous ?? change.base);

  if (!change.previous || change.previous === change.base) {
    return files;
  }

  // Both diffs end at current, so line numbers agree even after a rebase.
  const branch = new Map(
    (await diff(change.base)).map((file) => [file.path, file]),
  );

  for (const file of files) {
    const original = branch.get(file.path);

    for (const line of file.added) {
      if (!original?.added.has(line)) {
        file.added.delete(line);
        continue;
      }

      const prefix = original.unchangedPrefixes?.get(line);

      if (prefix && prefix > (file.unchangedPrefixes?.get(line) ?? 0)) {
        (file.unchangedPrefixes ??= new Map()).set(line, prefix);
      }
    }

    if (original?.status !== "A") {
      file.status = "M";
    }
  }

  return files.filter((file) => file.added.size > 0);
}

function toReport(
  diagnostics: HygieneDiagnostic[],
  notices: string[],
): FindingsReport {
  const findings = diagnostics.map((diagnostic, index) => {
    const judged =
      diagnostic.probability === undefined
        ? ""
        : ` (Clef ${diagnostic.probability.toFixed(2)})`;

    return {
      id: String(index + 1),
      severity: FINDING_SEVERITIES[diagnostic.severity],
      file: diagnostic.file,
      line: diagnostic.line,
      column: diagnostic.column,
      endLine: diagnostic.endLine,
      rule: diagnostic.rule,
      claim: `${diagnostic.message}${judged}`,
      fix: diagnostic.fix,
    };
  });

  return {
    clean: findings.length === 0,
    findings,
    notes: notices.length > 0 ? [...new Set(notices)].join(" ") : undefined,
  };
}

function hygieneResult(
  idPrefix: string,
  diagnostics: HygieneDiagnostic[],
  notices: string[],
): AuditorResult {
  return {
    source: "hygiene",
    title: "Hygiene",
    idPrefix,
    ok: true,
    text: `${diagnostics.length} hygiene diagnostics`,
    report: toReport(diagnostics, notices),
  };
}

export async function hygieneAudit(
  changes: RepoChange[],
  clef: ClefConfig | undefined,
  signal: AbortSignal,
): Promise<HygieneAudit> {
  let results: LintResult[];
  let files: ChangedFile[][];

  try {
    files = await Promise.all(
      changes.map((change) => auditFiles(change, signal)),
    );
    results = await Promise.all(
      changes.map((change, index) =>
        lint({
          root: change.root,
          ref: change.current,
          changedFiles: files[index],
          clef,
          formatted: change.formatters.length > 0,
          signal,
        }),
      ),
    );
  } catch (error) {
    return {
      results: [
        {
          source: "hygiene",
          title: "Hygiene",
          idPrefix: "CR",
          ok: false,
          text: String(error),
        },
      ],
      diagnostics: [],
      comments: [],
      clefReachable: false,
    };
  }

  const diagnostics = results.flatMap((result) => result.diagnostics);

  return {
    results: [
      hygieneResult(
        "CR",
        diagnostics.filter(
          (diagnostic) => !REFACTOR_RULE.test(diagnostic.rule),
        ),
        results.flatMap((result) => result.notices),
      ),
      hygieneResult(
        "HR",
        diagnostics.filter((diagnostic) => REFACTOR_RULE.test(diagnostic.rule)),
        [],
      ),
    ],
    files: files.flat(),
    diagnostics,
    comments: results.flatMap((result, index) => {
      return result.comments.map((comment) => ({
        ...comment,
        root: changes[index].root,
      }));
    }),
    clefReachable: results.every((result) => result.clef === "ok"),
  };
}

function lineList(
  spans: { line: number; endLine: number; rule?: string }[],
): string {
  return spans
    .map((span) => {
      const lines =
        span.endLine > span.line
          ? `${span.line}-${span.endLine}`
          : `${span.line}`;

      return span.rule ? `${lines} ${span.rule}` : lines;
    })
    .join(", ");
}

function byFile<Entry extends { file: string }>(
  entries: Entry[],
): Map<string, Entry[]> {
  const files = new Map<string, Entry[]>();

  for (const entry of entries) {
    files.set(entry.file, [...(files.get(entry.file) ?? []), entry]);
  }

  return files;
}

// Told to refactor-review so it neither repeats the linter's findings nor reviews comments.
export function reportedSection(hygiene: HygieneAudit): string {
  const diagnostics = byFile(
    hygiene.diagnostics.map((diagnostic) => ({
      file: diagnostic.file,
      line: diagnostic.line,
      endLine: diagnostic.endLine ?? diagnostic.line,
      rule: diagnostic.rule,
    })),
  );

  const comments = byFile(
    hygiene.comments.map((comment) => ({ ...comment, file: comment.path })),
  );

  const lines = [
    "Do not review comments at all: comment-review judges every comment this change added or left next to edited code.",
  ];

  if (diagnostics.size > 0) {
    lines.push(
      "Already reported by the hygiene linter; do not repeat these, or report the same problem on the same lines:",
      ...[...diagnostics].map(
        ([file, spans]) => `- ${file}: ${lineList(spans)}`,
      ),
    );
  }

  if (comments.size > 0) {
    lines.push(
      "Comments already sent to comment-review:",
      ...[...comments].map(([file, spans]) => `- ${file}: ${lineList(spans)}`),
    );
  }

  return lines.join("\n");
}

function overlaps(span: Span, other: Span): boolean {
  return (
    span.file === other.file &&
    span.line <= other.endLine &&
    other.line <= span.endLine
  );
}

function repeatedSpans(rule: string, hygiene: HygieneAudit): Span[] {
  if (COMMENT_FAMILY.test(rule)) {
    return hygiene.comments.map((comment) => ({
      ...comment,
      file: comment.path,
    }));
  }

  const family = REPEAT_FAMILIES.find((entry) => entry.reviewerRule.test(rule));

  return hygiene.diagnostics
    .filter((diagnostic) => family?.hygieneRules.has(diagnostic.rule))
    .map((diagnostic) => ({
      ...diagnostic,
      endLine: diagnostic.endLine ?? diagnostic.line,
    }));
}

export function inScope(
  result: AuditorResult,
  files: ChangedFile[] | undefined,
): AuditorResult {
  const report = result.report;

  if (!report || !files || !report.findings.length) {
    return result;
  }

  const findings = report.findings.filter((finding) => {
    const end = finding.endLine ?? finding.line;

    return files.some((file) => {
      if (file.path !== finding.file) {
        return false;
      }

      for (const line of file.added) {
        if (line >= finding.line && line <= end) {
          return true;
        }
      }

      return false;
    });
  });

  return {
    ...result,
    report: { ...report, findings, clean: !findings.length },
  };
}

// Drops refactor-review findings about complexity, duplication or comments on lines where hygiene already reported the same family.
export function withoutRepeats(
  result: AuditorResult,
  hygiene: HygieneAudit,
): AuditorResult {
  if (!result.report) {
    return result;
  }

  const dropped: string[] = [];

  const findings = result.report.findings.filter((finding) => {
    const span = {
      file: finding.file,
      line: finding.line,
      endLine: finding.endLine ?? finding.line,
    };

    const repeated = repeatedSpans(finding.rule, hygiene).some((other) =>
      overlaps(span, other),
    );

    if (repeated) {
      dropped.push(`${finding.file}:${finding.line} ${finding.rule}`);
    }

    return !repeated;
  });

  if (dropped.length === 0) {
    return result;
  }

  const note = `Dropped ${dropped.length} findings that repeat hygiene's: ${dropped.join("; ")}.`;

  return {
    ...result,
    report: {
      ...result.report,
      clean: findings.length === 0,
      findings,
      notes: [result.report.notes, note].filter(Boolean).join(" "),
    },
  };
}
