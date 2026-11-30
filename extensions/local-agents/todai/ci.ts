import type {
  Check,
  CheckContext,
  Repository,
  Tab,
  Trigger,
} from "../definition.ts";
import { errorMessage } from "../errors.ts";
import type { FailedJob, JobTiming, Pipeline } from "../forges/types.ts";
import { API_CONCURRENCY, mapWithLimit } from "../exec.ts";
import { shortHash, slug, truncate } from "../text.ts";
import {
  causeKey,
  errorSignature,
  jobFamily,
  LOG_TAIL_LINES,
  logLines,
} from "./signatures.ts";
import {
  extractCause,
  matchKnownCause,
  type FailureCause,
  type KnownCause,
} from "./causes.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

// A failure with the same job and error starts one investigation a week.
const REPEAT_AFTER_MS = 7 * DAY_MS;
const GROUP_RETENTION_MS = 30 * DAY_MS;

// A failure that has not happened again for this long counts as addressed.
const FAILURE_ADDRESSED_AFTER_MS = 3 * DAY_MS;
const CAUSE_CONCURRENCY = 4;
const OCCURRENCES_KEPT = 10;
const LOG_TAIL_MAX_CHARACTERS = 15_000;
const TAB_JOB_NAME_MAX_CHARACTERS = 60;
const BRANCH_HASH_CHARACTERS = 6;

const PIPELINES_SAMPLED = 20;
const MINIMUM_PIPELINES = 5;
const SLOWEST_JOBS = 5;
const TABLE_JOBS = 15;
const REGRESSION_RATIO = 1.25;
const REGRESSION_MINIMUM_SECONDS = 60;
const SNAPSHOT_EVERY_MS = DAY_MS;
const SNAPSHOTS_KEPT = 14;
const REFERENCE_MINIMUM_AGE_MS = 5 * DAY_MS;
const RECENT_PIPELINES_SHOWN = 5;
const MEDIAN = 0.5;
const NINETIETH_PERCENTILE = 0.9;

interface FailureGroup {
  handledAt?: string;
  // What the cause is and the first job that hit it, so Clef can compare later failures with it.
  description?: string;
  jobName?: string;
  occurrences: {
    url: string;
    finishedAt: string;
    where: string;
  }[];
}

interface FailureMemory {
  since?: Record<string, string>;
  // By cause; see causeKey.
  causes?: Record<string, FailureGroup>;
  // By job name and signature, from before failures were grouped by cause. Read only, to keep suppressing a job handled
  // under the old keys until its week is over, and pruned like causes.
  groups?: Record<string, FailureGroup>;
}

function trunkWorktree(
  trunk: string,
  branch: string,
  extraFetch: string[] = [],
): Trigger["worktree"] {
  return {
    branch,
    fetch: [trunk, ...extraFetch],
    start: `origin/${trunk}`,
  };
}

function jobTab(repository: Repository, prefix: string, jobName: string): Tab {
  return {
    key: `${repository.url}:${prefix}:${jobName}`,
    label: `${prefix} - ${truncate(jobName, TAB_JOB_NAME_MAX_CHARACTERS)}`,
  };
}

// Clairic's cause, or the signature's when Clairic is not configured or fails.
function readCause(
  context: CheckContext,
  repository: Repository,
  jobName: string,
  lines: string[],
): Promise<FailureCause> {
  const signature = errorSignature(lines);

  return extractCause(
    context.config.clairic,
    repository.url,
    jobName,
    lines,
    signature,
  ).catch((error) => {
    context.log(
      `Clairic could not read the cause of ${jobName}: ${errorMessage(error)}`,
    );

    const signatureKey = causeKey(repository.url, jobName, signature);

    return {
      key: signatureKey,
      description: signature.text,
      signatureKey,
    };
  });
}

// A cause not seen before becomes the recent one Clef judges it to be, if Clef is sure.
async function knownCauseFor(
  context: CheckContext,
  repository: Repository,
  causes: Record<string, FailureGroup>,
  cause: FailureCause,
  jobName: string,
  lines: string[],
): Promise<FailureCause> {
  if (causes[cause.key]) {
    return cause;
  }

  // Recorded before Clairic named causes, under the signature's key and without a description to compare.
  if (causes[cause.signatureKey]) {
    return {
      ...cause,
      key: cause.signatureKey,
    };
  }

  const match = await matchKnownCause(
    context.config.clef,
    { ...cause, jobName },
    lines,
    recentCauses(repository, causes, context.now),
  ).catch((error) => {
    context.log(
      `Clef could not compare ${jobName} with known causes: ${errorMessage(error)}`,
    );

    return undefined;
  });

  if (!match) {
    return cause;
  }

  context.log(
    `${jobName}: same cause as ${match.cause.jobName} (${match.cause.description.slice(0, 80)}), Clef ${match.score.toFixed(2)}`,
  );

  return {
    ...match.cause,
    signatureKey: cause.signatureKey,
  };
}

// The repository's causes with an occurrence in the repeat window, newest first.
function recentCauses(
  repository: Repository,
  causes: Record<string, FailureGroup>,
  now: Date,
): KnownCause[] {
  return Object.entries(causes)
    .flatMap(([key, group]) => {
      const last = group.occurrences.at(-1);

      const isRecent =
        last !== undefined &&
        now.getTime() - Date.parse(last.finishedAt) < REPEAT_AFTER_MS;

      return key.startsWith(`${repository.url}:`) &&
        isRecent &&
        group.description &&
        group.jobName
        ? [
            {
              key,
              description: group.description,
              jobName: group.jobName,
              lastAt: last.finishedAt,
            },
          ]
        : [];
    })
    .sort((a, b) => Date.parse(b.lastAt) - Date.parse(a.lastAt))
    .map(({ key, description, jobName }) => ({ key, description, jobName }));
}

async function failureTriggers(
  context: CheckContext,
  repository: Repository,
  memory: FailureMemory,
): Promise<Trigger[]> {
  const { now } = context;
  const since = (memory.since ??= {});
  const causes = (memory.causes ??= {});
  const legacyGroups = memory.groups ?? {};
  const { forge } = repository;
  const trunk = await forge.defaultBranch();
  const pulls = await forge.openPullRequests();
  // The first run only sets the cursor; failures from before the agent was installed are not investigated.
  const start = since[repository.url] ?? now.toISOString();

  const jobs = (await forge.failedJobs(new Date(start))).sort(
    (a, b) => Date.parse(a.finishedAt) - Date.parse(b.finishedAt),
  );

  const triggers: Trigger[] = [];
  const latest = jobs.at(-1)?.finishedAt ?? start;

  const pullFor = (job: FailedJob) =>
    pulls.find(
      (candidate) =>
        candidate.number === job.pullRequest ||
        (job.pullRequest === undefined &&
          candidate.sourceBranch === job.branch),
    );

  const relevant = jobs.filter(
    (job) => pullFor(job) !== undefined || job.branch === trunk,
  );

  const jobLines = await mapWithLimit(relevant, API_CONCURRENCY, async (job) =>
    logLines(await forge.jobLog(job)),
  );

  const extracted = await mapWithLimit(
    [...relevant.entries()],
    CAUSE_CONCURRENCY,
    ([index, job]) => readCause(context, repository, job.name, jobLines[index]),
  );

  for (const [index, job] of relevant.entries()) {
    const pull = pullFor(job);
    const lines = jobLines[index];

    // One at a time, so a cause found for an earlier job in this tick is known to the next.
    const cause = await knownCauseFor(
      context,
      repository,
      causes,
      extracted[index],
      job.name,
      lines,
    );

    const groupKey = cause.key;

    const group = (causes[groupKey] ??= {
      occurrences: [],
      description: cause.description,
      jobName: job.name,
    });

    const where = pull ? `${pull.url} (${pull.author})` : trunk;

    group.occurrences = [
      ...group.occurrences,
      {
        url: job.url,
        finishedAt: job.finishedAt,
        where,
      },
    ].slice(-OCCURRENCES_KEPT);

    const recent = (at: string | undefined) =>
      at !== undefined && now.getTime() - Date.parse(at) < REPEAT_AFTER_MS;

    const handledUnderOldKey = Object.entries(legacyGroups).some(
      ([key, legacy]) =>
        key.startsWith(`${repository.url}:${job.name}:`) &&
        recent(legacy.handledAt),
    );

    const handledRecently = recent(group.handledAt) || handledUnderOldKey;

    if (handledRecently) {
      continue;
    }

    group.handledAt = now.toISOString();
    triggers.push(
      failureTrigger(repository, {
        groupKey,
        job,
        trunk,
        where,
        signature: cause.description,
        lines,
        group,
        pullHeadRef: pull?.headRef,
      }),
    );
  }

  since[repository.url] = latest;

  return triggers;
}

function forgetOldGroups(memory: FailureMemory, now: Date): void {
  for (const groups of [memory.causes ?? {}, memory.groups ?? {}]) {
    for (const [key, group] of Object.entries(groups)) {
      const last = group.occurrences.at(-1);

      if (
        !last ||
        now.getTime() - Date.parse(last.finishedAt) > GROUP_RETENTION_MS
      ) {
        delete groups[key];
      }
    }
  }
}

interface Failure {
  groupKey: string;
  job: FailedJob;
  trunk: string;
  // Where the job ran: the pull request and its author, or the default branch.
  where: string;
  // What the cause is; see FailureCause.
  signature: string;
  lines: string[];
  group: FailureGroup;
  pullHeadRef: string | undefined;
}

function failureTrigger(
  repository: Repository,
  {
    groupKey,
    job,
    trunk,
    where,
    signature,
    lines,
    group,
    pullHeadRef,
  }: Failure,
): Trigger {
  const occurrences = group.occurrences
    .map(
      (occurrence) =>
        `- ${occurrence.finishedAt} ${occurrence.url} on ${occurrence.where}`,
    )
    .join("\n");

  const allowed = job.allowedToFail
    ? " The job is allowed to fail, so it did not block the pipeline."
    : "";

  return {
    key: `ci:${repository.url}:${job.id}`,
    concern: `ci:${groupKey}`,
    playbook: "ci-failure",
    repository: repository.url,
    // One tab and worktree per cause, labelled with the first job that hit it.
    tab: {
      key: `${repository.url}:ci:${groupKey}`,
      label: `ci - ${truncate(job.name, TAB_JOB_NAME_MAX_CHARACTERS)}`,
    },
    worktree: trunkWorktree(
      trunk,
      `todai/ci-${shortHash(groupKey).slice(0, BRANCH_HASH_CHARACTERS)}-${slug(jobFamily(job.name))}`,
      pullHeadRef ? [pullHeadRef] : [],
    ),
    prompt: `The CI job \`${job.name}\` failed on ${where} at commit ${job.sha}: ${job.url}.${allowed}

The worktree is on \`origin/${trunk}\`.${
      pullHeadRef
        ? ` The pull request's head has been fetched; if \`git show ${job.sha}\` fails, the failing commit is a merge result, so run \`git fetch origin ${pullHeadRef.replace(/\/head$/, "/merge")}\` first.`
        : ""
    }

Cause: \`${signature}\`

Failures with this cause seen recently:
${occurrences}

End of the job log:

\`\`\`
${truncate(lines.slice(-LOG_TAIL_LINES).join("\n"), LOG_TAIL_MAX_CHARACTERS)}
\`\`\``,
  };
}

export const ciFailuresCheck: Check = {
  name: "ci-failures",
  everyMinutes: 5,
  maxOpenTabs: 4,
  async run(context) {
    // SAFETY: only this check writes its memory, and only with this shape.
    const memory = context.memory as FailureMemory;
    const triggers: Trigger[] = [];

    for (const repository of context.repositories) {
      triggers.push(...(await failureTriggers(context, repository, memory)));
    }

    forgetOldGroups(memory, context.now);

    const recentGroups = Object.entries({
      ...memory.groups,
      ...memory.causes,
    }).filter(([, group]) => {
      const last = group.occurrences.at(-1);

      return (
        last !== undefined &&
        context.now.getTime() - Date.parse(last.finishedAt) <
          FAILURE_ADDRESSED_AFTER_MS
      );
    });

    return {
      triggers,
      openConcerns: recentGroups.map(([groupKey]) => `ci:${groupKey}`),
    };
  },
};

interface JobSummary {
  name: string;
  median: number;
  p90: number;
  reference?: number;
}

interface Snapshot {
  at: string;
  medians: Record<string, number>;
}

interface SpeedMemory {
  snapshots?: Record<string, Snapshot[]>;
  handled?: Record<string, string>;
  // Job timings by repository and pipeline id, so each run fetches only new pipelines.
  jobs?: Record<string, Record<string, JobTiming[]>>;
}

function percentile(samples: number[], fraction: number): number {
  const sorted = [...samples].sort((a, b) => a - b);

  return (
    sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))] ??
    0
  );
}

function jobSummaries(
  jobs: JobTiming[][],
  reference: Record<string, number> | undefined,
): JobSummary[] {
  const durations = new Map<string, number[]>();

  for (const job of jobs.flat()) {
    durations.set(job.name, [...(durations.get(job.name) ?? []), job.seconds]);
  }

  return [...durations.entries()]
    .map(([name, seconds]) => ({
      name,
      median: percentile(seconds, MEDIAN),
      p90: percentile(seconds, NINETIETH_PERCENTILE),
      reference: reference?.[name],
    }))
    .sort((a, b) => b.median - a.median);
}

function isRegression(timing: JobSummary): boolean {
  return (
    timing.reference !== undefined &&
    timing.median > timing.reference * REGRESSION_RATIO &&
    timing.median - timing.reference > REGRESSION_MINIMUM_SECONDS
  );
}

function formatSeconds(seconds: number | undefined): string {
  return seconds === undefined ? "-" : `${Math.round(seconds)}s`;
}

// The pipelines the speed check compares: pushes to the default branch, and merge trains, whose duration is how long a
// merge waits.
interface PipelineSet {
  // Distinguishes the set's memory, branch, and tab; empty for the default branch, which came first.
  key: "" | "train";
  describe(trunk: string): string;
  fetch(repository: Repository, trunk: string): Promise<Pipeline[]>;
}

const PIPELINE_SETS: PipelineSet[] = [
  {
    key: "",
    describe: (trunk) => `successful pipelines on ${trunk}`,
    fetch: (repository, trunk) =>
      repository.forge.successfulPipelines(trunk, PIPELINES_SAMPLED),
  },
  {
    key: "train",
    describe: () => "successful merge train pipelines",
    fetch: (repository) =>
      repository.forge.successfulMergeTrainPipelines(PIPELINES_SAMPLED),
  },
];

function memoryKey(repository: Repository, set: PipelineSet): string {
  return set.key ? `${repository.url}#${set.key}` : repository.url;
}

interface SpeedCandidate {
  repository: Repository;
  set: PipelineSet;
  trunk: string;
  pipelines: Pipeline[];
  timings: JobSummary[];
  chosen: JobSummary;
}

function speedTrigger(
  { repository, set, trunk, pipelines, timings, chosen }: SpeedCandidate,
  now: Date,
): Trigger {
  const reason = isRegression(chosen)
    ? `its median went from ${formatSeconds(chosen.reference)} to ${formatSeconds(chosen.median)} in about a week`
    : `it is one of the ${SLOWEST_JOBS} slowest jobs`;

  const table = timings
    .slice(0, TABLE_JOBS)
    .map(
      (timing) =>
        `| ${timing.name} | ${formatSeconds(timing.median)} | ${formatSeconds(timing.p90)} | ${formatSeconds(timing.reference)} |`,
    )
    .join("\n");

  const pipelineMedian = percentile(
    pipelines.map((pipeline) => pipeline.seconds),
    MEDIAN,
  );

  const [date] = now.toISOString().split("T");
  const key = memoryKey(repository, set);
  const where = set.key ? `${set.key} ` : "";

  const trainNote = set.key
    ? " A merge train pipeline runs for every merge, so its duration is how long each merge waits."
    : "";

  return {
    key: `ci-speed:${key}:${chosen.name}:${date}`,
    concern: `ci-speed:${key}:${chosen.name}`,
    playbook: "ci-speed",
    repository: repository.url,
    tab: jobTab(repository, `ci speed ${where}`.trim(), chosen.name),
    worktree: trunkWorktree(
      trunk,
      `todai/ci-speed-${where.replace(" ", "-")}${slug(chosen.name)}`,
    ),
    prompt: `Make the CI job \`${chosen.name}\` faster in ${set.describe(trunk)}: ${reason}.${trainNote}

Timings from the last ${pipelines.length} ${set.describe(trunk)}; the median pipeline took ${formatSeconds(pipelineMedian)}. The reference column is the median about a week ago.

| Job | Median | p90 | Reference |
| --- | --- | --- | --- |
${table}

Recent pipelines:
${pipelines
  .slice(0, RECENT_PIPELINES_SHOWN)
  .map((pipeline) => `- ${pipeline.url} (${formatSeconds(pipeline.seconds)})`)
  .join("\n")}`,
  };
}

// Job timings for the pipelines, fetching only those not cached from earlier runs.
async function cachedPipelineJobs(
  repository: Repository,
  key: string,
  memory: SpeedMemory,
  pipelines: Pipeline[],
): Promise<Record<string, JobTiming[]>> {
  const cached = (memory.jobs ??= {})[key] ?? {};
  const missing = pipelines.filter((pipeline) => !cached[pipeline.id]);

  const fetched = await mapWithLimit(missing, API_CONCURRENCY, (pipeline) =>
    repository.forge.pipelineJobs(pipeline),
  );

  const jobsByPipeline = Object.fromEntries(
    pipelines.map((pipeline) => [
      pipeline.id,
      cached[pipeline.id] ?? fetched[missing.indexOf(pipeline)],
    ]),
  );

  memory.jobs[key] = jobsByPipeline;

  return jobsByPipeline;
}

// Adds today's medians unless a snapshot was taken in the last day.
function withSnapshot(
  snapshots: Snapshot[],
  timings: JobSummary[],
  now: Date,
): Snapshot[] {
  const latest = snapshots.at(-1);

  if (latest && now.getTime() - Date.parse(latest.at) < SNAPSHOT_EVERY_MS) {
    return snapshots;
  }

  return [
    ...snapshots,
    {
      at: now.toISOString(),
      medians: Object.fromEntries(
        timings.map((timing) => [timing.name, timing.median]),
      ),
    },
  ].slice(-SNAPSHOTS_KEPT);
}

async function speedCandidate(
  repository: Repository,
  set: PipelineSet,
  memory: SpeedMemory,
  now: Date,
): Promise<SpeedCandidate | undefined> {
  const key = memoryKey(repository, set);
  const snapshotsBySet = (memory.snapshots ??= {});
  const handled = (memory.handled ??= {});
  const trunk = await repository.forge.defaultBranch();
  const pipelines = await set.fetch(repository, trunk);

  if (pipelines.length < MINIMUM_PIPELINES) {
    return undefined;
  }

  const jobsByPipeline = await cachedPipelineJobs(
    repository,
    key,
    memory,
    pipelines,
  );

  const snapshots = snapshotsBySet[key] ?? [];

  const reference = snapshots.find(
    (snapshot) =>
      now.getTime() - Date.parse(snapshot.at) >= REFERENCE_MINIMUM_AGE_MS,
  );

  const timings = jobSummaries(
    Object.values(jobsByPipeline),
    reference?.medians,
  );

  snapshotsBySet[key] = withSnapshot(snapshots, timings, now);

  const slowdown = (timing: JobSummary) =>
    timing.median - (timing.reference ?? timing.median);

  const regressions = timings
    .filter(isRegression)
    .sort((a, b) => slowdown(b) - slowdown(a));

  const candidates = [...regressions, ...timings.slice(0, SLOWEST_JOBS)];

  const chosen = candidates.find((timing) => {
    const at = handled[`${key}:${timing.name}`];

    return !at || now.getTime() - Date.parse(at) >= REPEAT_AFTER_MS;
  });

  if (!chosen) {
    return undefined;
  }

  handled[`${key}:${chosen.name}`] = now.toISOString();

  return {
    repository,
    set,
    trunk,
    pipelines,
    timings,
    chosen,
  };
}

// Starts at most one optimisation per run, so an hourly schedule cannot flood the session.
export const ciSpeedCheck: Check = {
  name: "ci-speed",
  everyMinutes: 60,
  // Each speed run ends by asking the user to open a merge request; more than two unanswered ones is noise.
  maxOpenTabs: 2,
  actOnFirstRun: true,
  workingHours: {
    from: 10,
    to: 19,
  },
  async run(context) {
    // SAFETY: only this check writes its memory, and only with this shape.
    const memory = context.memory as SpeedMemory;

    const sources = context.repositories.flatMap((repository) =>
      PIPELINE_SETS.map((set) => ({
        repository,
        set,
      })),
    );

    // Each hour starts with a different repository and pipeline set, so one with many slow jobs cannot starve the rest.
    const offset = context.now.getHours() % Math.max(1, sources.length);

    for (const { repository, set } of [
      ...sources.slice(offset),
      ...sources.slice(0, offset),
    ]) {
      const candidate = await speedCandidate(
        repository,
        set,
        memory,
        context.now,
      );

      if (candidate) {
        return { triggers: [speedTrigger(candidate, context.now)] };
      }
    }

    return { triggers: [] };
  },
};
