import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { FileEntry } from "@earendil-works/pi-coding-agent";

const SessionFocusSchema = Type.Object({
  feature: Type.Optional(Type.String()),
  task: Type.Optional(Type.String()),
  category: Type.Optional(Type.String()),
});

export type SessionFocus = Static<typeof SessionFocusSchema>;

export const ENTRY_TYPE = "session-focus";

export const MAX_MESSAGE_CHARACTERS = 4000;

export const CategorySchema = Type.String({
  description: "Short kebab-case name for the kind of work",
});

export const CATEGORY_GUIDANCE = [
  "category: the broad area of work, as a short kebab-case name such as 'ci', 'docs', or 'testing'.",
  "One category spans many sessions, repositories, and pull requests, and a handful cover all of someone's work, so never name a single feature, ticket, component, or task.",
  "Reuse an existing category whenever the work is close to it; add a new one only when the work clearly fits none of them.",
].join(" ");

export function describe(focus: SessionFocus): string {
  const parts: string[] = [];

  if (focus.feature) {
    parts.push(`Working on ${focus.feature}`);
  }

  if (focus.task) {
    parts.push(`Doing ${focus.task}`);
  }

  return parts.join(" | ") || "no focus set";
}

export function toCategoryName(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function isSessionFocus(value: unknown): value is SessionFocus {
  return Value.Check(SessionFocusSchema, value);
}

export function focusFromEntry(entry: FileEntry): SessionFocus | undefined {
  if (
    entry.type !== "custom" ||
    entry.customType !== ENTRY_TYPE ||
    !isSessionFocus(entry.data)
  ) {
    return undefined;
  }

  return entry.data;
}
