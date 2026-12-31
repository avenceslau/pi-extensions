import { calculateCost, type Usage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";

const REPORT_TYPE = "pi-spend-report";

const money = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 3,
  maximumFractionDigits: 3,
});

interface SpendReportData {
  title: string;
  lines: string[];
  expandedLines?: string[];
  footer: string;
}

interface Spend {
  cost: number;
  unpricedTokens: number;
}

interface SpendEvent extends Spend {
  timestamp?: number;
}

interface SessionRecord {
  created: Date;
  eventKeys: Set<string>;
  id: string;
  label: string;
  parentPath?: string;
  path: string;
}

interface UsageSource {
  usage?: Usage;
  provider?: string;
  model?: string;
  timestamp?: number | string;
}

function usageSource(entry: SessionEntry): UsageSource | undefined {
  switch (entry?.type) {
    case "usage":
      return entry;
    case "compaction":
    case "branch_summary":
      return entry.usage ? entry : undefined;
    case "message": {
      const message = entry.message;

      if (
        message?.role === "assistant" ||
        (message?.role === "toolResult" && message.usage)
      ) {
        return message;
      }
    }
  }
}

function usageSpend(
  { usage, provider, model }: UsageSource,
  registry: ExtensionContext["modelRegistry"],
): Spend {
  const saved = usage?.cost?.total;
  const cost = saved !== undefined && Number.isFinite(saved) ? saved : 0;

  if (
    cost !== 0 ||
    usage?.cost?.totalFromProvider ||
    !usage ||
    !Number.isFinite(usage.totalTokens) ||
    usage.totalTokens <= 0
  ) {
    return { cost, unpricedTokens: 0 };
  }

  const current =
    provider && model ? registry.find(provider, model) : undefined;

  if (current) {
    const estimate = calculateCost(current, {
      ...usage,
      cost: { ...usage.cost },
    });

    if (Number.isFinite(estimate.total) && estimate.total > 0) {
      return { cost: estimate.total, unpricedTokens: 0 };
    }
  }

  return { cost: 0, unpricedTokens: usage.totalTokens };
}

function addSpend(total: Spend, event: Spend) {
  total.cost += event.cost;
  total.unpricedTokens += event.unpricedTokens;
}

function formatSpend({ cost, unpricedTokens }: Spend) {
  const amount = money.format(cost);

  if (!unpricedTokens) {
    return amount;
  }

  const tokens = `${unpricedTokens.toLocaleString()} unpriced token${unpricedTokens === 1 ? "" : "s"}`;

  return cost ? `${amount} + ${tokens}` : tokens;
}

export default function (
  pi: Pick<
    ExtensionAPI,
    "registerEntryRenderer" | "registerCommand" | "appendEntry"
  >,
) {
  pi.registerEntryRenderer<SpendReportData>(
    REPORT_TYPE,
    (entry, { expanded }, theme) => {
      const data = entry.data;

      if (!data) {
        return new Text(theme.fg("error", "Spend report is unavailable"), 0, 0);
      }

      const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
      box.addChild(new Text(theme.bold(theme.fg("accent", data.title)), 0, 0));
      box.addChild(
        new Text(
          (expanded ? (data.expandedLines ?? data.lines) : data.lines).join(
            "\n",
          ),
          0,
          0,
        ),
      );
      box.addChild(new Text(theme.fg("dim", data.footer), 0, 0));

      return box;
    },
  );

  pi.registerCommand("spend", {
    description: "Show estimated spend from saved Pi sessions",
    getArgumentCompletions: (prefix) => {
      const values = ["daily", "sessions"];
      const matches = values.filter((value) => value.startsWith(prefix.trim()));

      return matches.length > 0
        ? matches.map((value) => ({ value, label: value }))
        : null;
    },
    handler: async (args, ctx) => {
      const mode = args.trim().toLowerCase();

      if (mode && mode !== "daily" && mode !== "sessions") {
        ctx.ui.notify("Usage: /spend [daily|sessions]", "warning");

        return;
      }

      ctx.ui.setStatus("pi-spend", "Reading session costs…");

      try {
        const activeSessionManager = ctx.sessionManager as SessionManager;

        const sessions = activeSessionManager.usesDefaultSessionDir()
          ? await SessionManager.listAll()
          : await SessionManager.listAll(activeSessionManager.getSessionDir());

        const events = new Map<string, SpendEvent>();
        const sessionRecords: SessionRecord[] = [];
        let unreadableSessions = 0;
        let malformedLines = 0;
        let invalidUsageRecords = 0;
        let estimatedRecords = 0;
        let responses = 0;
        const unpricedModels = new Set<string>();

        for (const session of sessions) {
          let content: string;

          try {
            content = await readFile(session.path, "utf8");
          } catch {
            unreadableSessions += 1;
            continue;
          }

          const eventKeys = new Set<string>();
          const sessionStart = session.created.getTime();

          for (const line of content.split("\n")) {
            if (!line) {
              continue;
            }

            let entry: SessionEntry;

            try {
              entry = JSON.parse(line);
            } catch {
              malformedLines += 1;
              continue;
            }

            const source = usageSource(entry);

            if (!source) {
              continue;
            }

            const messageTimestamp = source.timestamp;
            const entryTimestamp = Date.parse(entry.timestamp);

            const timestamp =
              typeof messageTimestamp === "number" &&
              Number.isFinite(messageTimestamp)
                ? messageTimestamp
                : Number.isFinite(entryTimestamp)
                  ? entryTimestamp
                  : Number.isFinite(sessionStart)
                    ? sessionStart
                    : undefined;

            // Forks and clones preserve entry IDs and timestamps, including summary entries.
            const identity =
              typeof entry.id === "string" ? entry.id : JSON.stringify(source);

            const eventKey = `${identity}\u0000${entry.timestamp ?? source.timestamp ?? ""}`;
            eventKeys.add(eventKey);

            if (events.has(eventKey)) {
              continue;
            }

            if (
              entry.type === "message" &&
              entry.message.role === "assistant"
            ) {
              responses += 1;
            }

            const spend = usageSpend(source, ctx.modelRegistry);
            events.set(eventKey, { ...spend, timestamp });

            if (spend.unpricedTokens) {
              if (source.provider && source.model) {
                unpricedModels.add(`${source.provider}/${source.model}`);
              }
            } else if (spend.cost && spend.cost !== source.usage?.cost?.total) {
              estimatedRecords += 1;
            } else if (!Number.isFinite(source.usage?.cost?.total)) {
              invalidUsageRecords += 1;
            }
          }

          const home = homedir();

          const cwd = session.cwd.startsWith(home)
            ? `~${session.cwd.slice(home.length)}`
            : session.cwd;

          sessionRecords.push({
            created: session.created,
            eventKeys,
            id: session.id,
            label: session.name || cwd || "(unknown directory)",
            parentPath: session.parentSessionPath
              ? resolve(session.parentSessionPath)
              : undefined,
            path: resolve(session.path),
          });
        }

        const eventKeysBySession = new Map(
          sessionRecords.map((session) => [session.path, session.eventKeys]),
        );

        let attributionFallbacks = 0;

        const sessionSpends = sessionRecords.map((session) => {
          const parentKeys = session.parentPath
            ? eventKeysBySession.get(session.parentPath)
            : undefined;

          if (session.parentPath && !parentKeys) {
            attributionFallbacks += 1;
          }

          const spend = { cost: 0, unpricedTokens: 0 };

          for (const key of session.eventKeys) {
            const event = events.get(key);

            if (!event || parentKeys?.has(key)) {
              continue;
            }

            if (
              session.parentPath &&
              !parentKeys &&
              event.timestamp !== undefined &&
              event.timestamp < session.created.getTime()
            ) {
              continue;
            }

            addSpend(spend, event);
          }

          return {
            ...spend,
            created: session.created,
            id: session.id,
            label: session.label,
          };
        });

        const daily = new Map<string, Spend>();
        const total = { cost: 0, unpricedTokens: 0 };
        let earliest = Number.POSITIVE_INFINITY;
        let latest = Number.NEGATIVE_INFINITY;

        for (const event of events.values()) {
          addSpend(total, event);

          if (event.timestamp === undefined) {
            continue;
          }

          earliest = Math.min(earliest, event.timestamp);
          latest = Math.max(latest, event.timestamp);
          const date = new Date(event.timestamp);

          const day = [
            date.getFullYear(),
            String(date.getMonth() + 1).padStart(2, "0"),
            String(date.getDate()).padStart(2, "0"),
          ].join("-");

          const spend = daily.get(day) ?? { cost: 0, unpricedTokens: 0 };
          addSpend(spend, event);
          daily.set(day, spend);
        }

        const footerParts = [
          "Estimated from saved token usage; provider billing is authoritative.",
        ];

        if (unpricedModels.size) {
          footerParts.push(
            `No price recorded for ${[...unpricedModels].join(", ")}. Set cost in models.json to estimate past usage.`,
          );
        }

        if (estimatedRecords) {
          footerParts.push(
            `Estimated at current model rates: ${estimatedRecords.toLocaleString()} usage record${estimatedRecords === 1 ? "" : "s"}.`,
          );
        }

        if (unreadableSessions > 0) {
          footerParts.push(
            `${unreadableSessions} unreadable session${unreadableSessions === 1 ? "" : "s"} skipped.`,
          );
        }

        if (malformedLines > 0) {
          footerParts.push(
            `${malformedLines} malformed record${malformedLines === 1 ? "" : "s"} skipped.`,
          );
        }

        if (invalidUsageRecords > 0) {
          footerParts.push(
            `${invalidUsageRecords} usage record${invalidUsageRecords === 1 ? "" : "s"} had no valid cost.`,
          );
        }

        if (attributionFallbacks > 0) {
          footerParts.push(
            `${attributionFallbacks} child session${attributionFallbacks === 1 ? "" : "s"} used timestamp-based attribution because its parent was unavailable.`,
          );
        }

        let report: SpendReportData;

        if (mode === "daily") {
          const rows = [...daily.entries()]
            .filter(([, spend]) => spend.cost > 0 || spend.unpricedTokens)
            .sort(([left], [right]) => right.localeCompare(left))
            .map(
              ([day, spend]) => `${day}  ${formatSpend(spend).padStart(12)}`,
            );

          const visibleRows = rows.slice(0, 14);

          if (rows.length > visibleRows.length) {
            visibleRows.push(
              `… ${rows.length - visibleRows.length} more day${rows.length - visibleRows.length === 1 ? "" : "s"} (expand to view)`,
            );
          }

          const dailyRows =
            visibleRows.length > 0 ? visibleRows : ["No recorded daily spend."];

          const expandedDailyRows =
            rows.length > 0 ? rows : ["No recorded daily spend."];

          report = {
            title: "Pi Spend by Day",
            lines: [
              ...dailyRows,
              "",
              `Total       ${formatSpend(total).padStart(12)}`,
            ],
            expandedLines: [
              ...expandedDailyRows,
              "",
              `Total       ${formatSpend(total).padStart(12)}`,
            ],
            footer: footerParts.join(" "),
          };
        } else if (mode === "sessions") {
          const rows = sessionSpends
            .filter((session) => session.cost > 0 || session.unpricedTokens)
            .sort(
              (left, right) =>
                right.cost - left.cost ||
                right.unpricedTokens - left.unpricedTokens,
            )
            .map((session) => {
              const day = Number.isFinite(session.created.getTime())
                ? session.created.toISOString().slice(0, 10)
                : "unknown";

              return `${formatSpend(session).padStart(12)}  ${day}  ${session.id.slice(0, 8)}  ${session.label}`;
            });

          const visibleRows = rows.slice(0, 15);

          if (rows.length > visibleRows.length) {
            visibleRows.push(
              `… ${rows.length - visibleRows.length} more session${rows.length - visibleRows.length === 1 ? "" : "s"} (expand to view)`,
            );
          }

          report = {
            title: "Pi Spend by Session",
            lines:
              visibleRows.length > 0
                ? visibleRows
                : ["No recorded session spend."],
            expandedLines:
              rows.length > 0 ? rows : ["No recorded session spend."],
            footer: `${footerParts.join(" ")} Copied fork/clone history is excluded from child sessions.`,
          };
        } else {
          const range =
            Number.isFinite(earliest) && Number.isFinite(latest)
              ? `${new Date(earliest).toLocaleDateString()} – ${new Date(latest).toLocaleDateString()}`
              : "No recorded usage";

          report = {
            title: "Pi Spend",
            lines: [
              `Total:               ${formatSpend(total)}`,
              `Recorded responses:  ${responses.toLocaleString()}`,
              `Other usage records: ${(events.size - responses).toLocaleString()}`,
              `Saved sessions:      ${sessions.length.toLocaleString()}`,
              `Date range:          ${range}`,
              "",
              "Use /spend daily or /spend sessions for a breakdown.",
            ],
            footer: `${footerParts.join(" ")} Fork/clone history is de-duplicated.`,
          };
        }

        pi.appendEntry<SpendReportData>(REPORT_TYPE, report);
      } catch (error) {
        ctx.ui.notify(
          `Unable to calculate spend: ${error instanceof Error ? error.message : String(error)}`,
          "error",
        );
      } finally {
        ctx.ui.setStatus("pi-spend", undefined);
      }
    },
  });
}
