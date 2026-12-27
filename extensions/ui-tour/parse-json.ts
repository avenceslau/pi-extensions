import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import { errorMessage } from "./error-message.ts";

/** Checks a value from outside the program; the name says in errors where it came from. */
export function parseValue<Schema extends TSchema>(
  schema: Schema,
  value: unknown,
  name: string,
): Static<Schema> {
  if (Value.Check(schema, value)) {
    return value;
  }

  const problems = [...Value.Errors(schema, value)].map(
    (problem) => `${problem.instancePath || "/"}: ${problem.message}`,
  );

  throw new Error(`${name} is not valid:\n${problems.join("\n")}`);
}

export function parseJson<Schema extends TSchema>(
  schema: Schema,
  text: string,
  name: string,
): Static<Schema> {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${name} is not valid JSON: ${errorMessage(error)}`);
  }

  return parseValue(schema, parsed, name);
}
