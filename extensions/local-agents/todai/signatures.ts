import { shortHash } from "../text.ts";

export const LOG_TAIL_LINES = 150;
const SIGNATURE_MAX_CHARACTERS = 300;

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]|\u001b\][^\u0007]*\u0007/g;
const GITLAB_SECTION = /section_(?:start|end):\d+:[\w.-]+\r?/g;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?/;

// GitLab's timestamped logs mark each line with its stream, such as `01O` or `00E+`.
const GITLAB_STREAM = /^\d{2}[OE]\+?\s?/;
const GITLAB_COLLAPSED = /^\[collapsed=(?:true|false)\]/;

const ERROR_LINE =
  /\b(?:FAIL|FAILED|Error|ERROR|error|panicked|AssertionError|assert|Timeout|timed out|not ok)\b/;

const RUNNER_LINE =
  /^(?:ERROR: Job failed|Cleaning up|Uploading artifacts|##\[error\]Process completed with exit code|ELIFECYCLE|npm ERR! (?:code|path|command|A complete log))/;

export function logLines(log: string): string[] {
  return log
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(ANSI, "")
        .replace(GITLAB_SECTION, "")
        .replace(TIMESTAMP, "")
        .replace(GITLAB_STREAM, "")
        .replace(GITLAB_COLLAPSED, "")
        .trimEnd(),
    )
    .filter((line) => line.trim() !== "");
}

// The first error line near the end of the log, with numbers, hashes, and durations replaced, so the same failure in
// another run gets the same signature.
export interface ErrorSignature {
  text: string;
  // False when no line looked like an error and the signature is the log's last line, which says little about the cause.
  fromErrorLine: boolean;
}

export function errorSignature(lines: string[]): ErrorSignature {
  const tail = lines.slice(-LOG_TAIL_LINES);

  const errorLine = tail.find(
    (candidate) =>
      ERROR_LINE.test(candidate) && !RUNNER_LINE.test(candidate.trim()),
  );

  return {
    text: normalizeErrorText(errorLine ?? tail.at(-1) ?? ""),
    fromErrorLine: errorLine !== undefined,
  };
}

// Single-quoted names, numbers, and hashes are replaced so the same failure about another dashboard, line, or commit
// reads the same.
export function normalizeErrorText(text: string): string {
  return text
    .trim()
    .replace(/'[^']*'/g, "'<s>'")
    .replace(/\b[0-9a-f]{7,}\b/gi, "<hash>")
    .replace(/\d+(?:\.\d+)?/g, "<n>")
    .slice(0, SIGNATURE_MAX_CHARACTERS);
}

// A job name without what varies between runs of the same job, such as the packages a test shard got.
export function jobFamily(name: string): string {
  return name
    .replace(/@[\w.-]+\/[\w.-]+/g, "")
    .replace(/\+\d+ more/g, "")
    .replace(/\d+/g, "<n>")
    .replace(/\s+/g, " ")
    .trim();
}

// The same error is one cause whichever job hit it, so a failing test shared by several shards gets one investigation.
// Without an error line the signature only says how the job ended, so the job family is part of the cause.
export function causeKey(
  repository: string,
  jobName: string,
  signature: ErrorSignature,
): string {
  const hash = shortHash(signature.text);

  return signature.fromErrorLine
    ? `${repository}:${hash}`
    : `${repository}:${jobFamily(jobName)}:${hash}`;
}
