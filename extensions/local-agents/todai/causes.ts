import { askClairic, type ClairicAnswer } from "../../shared/clairic.ts";
import { askClef } from "../../shared/clef.ts";
import type { ClefConfig } from "../../shared/config-types.ts";
import { shortHash, truncate } from "../text.ts";
import {
  causeKey,
  normalizeErrorText,
  type ErrorSignature,
} from "./signatures.ts";

// Names a CI failure's cause, so failures with the same cause share one investigation. Clairic reads the failing test,
// the line that states the cause, and its error code from the log; Clef judges whether a cause not seen before is one
// of the recent ones in other words. Either can be missing or fail, and then the error signature decides alone.

const LOG_TAIL_CHARACTERS = 12_000;
const CONFIDENT = 0.7;
const DETERMINED = 0.2;

// Clef must be this sure two failures share a cause before a new one is merged into a known one.
const SAME_CAUSE_SCORE = 0.8;
const CLEF_MAX_CANDIDATES = 64;

export interface FailureCause {
  key: string;
  // What the cause is, in words a later failure can be compared with.
  description: string;
  // The key the error signature alone gives, which causes recorded before Clairic named them were stored under.
  signatureKey: string;
}

export interface KnownCause {
  key: string;
  description: string;
  jobName: string;
}

const CAUSE_FIELDS = {
  failing_test: {
    type: "text",
    instructions: "The failing test's file and name, when a test failed",
  },
  cause_line: {
    type: "text",
    instructions:
      "The log line that states why the job failed: the first failing test, assertion, compiler or lint error, or infrastructure error. Not wrap-up lines such as ELIFECYCLE, 'Command failed with exit code', or 'Job failed'.",
  },
  error_code: {
    type: "text",
    instructions:
      "An error code in that line, such as ERR_PNPM_META_FETCH_FAIL, TS2322, or an HTTP status",
  },
} as const;

function confident(answer: ClairicAnswer): string | undefined {
  return answer.confidence >= CONFIDENT && answer.pNull < DETERMINED
    ? answer.value
    : undefined;
}

function logTail(lines: string[]): string {
  return lines.join("\n").slice(-LOG_TAIL_CHARACTERS);
}

export async function extractCause(
  clairic: ClefConfig | undefined,
  repository: string,
  jobName: string,
  lines: string[],
  signature: ErrorSignature,
): Promise<FailureCause> {
  const signatureKey = causeKey(repository, jobName, signature);

  const fallback = {
    key: signatureKey,
    description: signature.text,
    signatureKey,
  };

  if (!clairic) {
    return fallback;
  }

  const answers = await askClairic(clairic, logTail(lines), CAUSE_FIELDS);
  const failingTest = confident(answers.failing_test);
  const causeLine = confident(answers.cause_line);
  const errorCode = confident(answers.error_code);

  if (failingTest) {
    return {
      key: `${repository}:test:${shortHash(normalizeErrorText(failingTest))}`,
      description: `failing test ${failingTest}`,
      signatureKey,
    };
  }

  if (causeLine) {
    const text = [errorCode, normalizeErrorText(causeLine)]
      .filter((part) => part !== undefined)
      .join(" ");

    return {
      key: `${repository}:${shortHash(text)}`,
      description: causeLine,
      signatureKey,
    };
  }

  return fallback;
}

// The known cause Clef judges this failure to share, if any; known causes are the repository's recent ones, newest
// first.
export async function matchKnownCause(
  clef: ClefConfig | undefined,
  failure: KnownCause,
  lines: string[],
  known: KnownCause[],
): Promise<{ cause: KnownCause; score: number } | undefined> {
  const candidates = known.slice(0, CLEF_MAX_CANDIDATES);

  if (!clef || candidates.length === 0) {
    return undefined;
  }

  const questions = Object.fromEntries(
    candidates.map((candidate, index) => [
      `cause_${index}`,
      {
        type: "noul" as const,
        instructions: `Does this CI failure have the same root cause as an earlier failure of the job "${candidate.jobName}" whose cause was: ${truncate(candidate.description, 500)}?`,
        criteria: {
          true: "The same failing test or assertion, the same compiler or lint error in the same code, or the same infrastructure, registry, or runner problem",
          false:
            "A different test, error, or problem, even if it is in the same job",
        },
      },
    ]),
  );

  const state = `Job: ${failure.jobName}\nCause: ${failure.description}\n\nEnd of the job log:\n${logTail(lines)}`;
  const { scores } = await askClef(clef, state, questions);

  const best = candidates
    .map((cause, index) => ({
      cause,
      score: scores[`cause_${index}`] ?? 0,
    }))
    .sort((a, b) => b.score - a.score)[0];

  return best && best.score >= SAME_CAUSE_SCORE ? best : undefined;
}
