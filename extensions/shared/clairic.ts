import { Type } from "typebox";
import { Value } from "typebox/value";
import { authHeaders, redactSecrets } from "./clef.ts";
import type { ClefConfig } from "./config-types.ts";

// Cloudflare Clairic extracts typed values from a state: a `text` field is an exact span of the state. Each answer has
// a confidence and p_null, the probability that the state does not determine it.

const CLAIRIC_TIMEOUT_MS = 60_000;
const USER_AGENT = "pi-extensions";

export interface ClairicTextField {
  type: "text";
  instructions: string;
}

export interface ClairicAnswer {
  value: string | undefined;
  confidence: number;
  pNull: number;
}

const ClairicAnswersSchema = Type.Object({
  answers: Type.Record(
    Type.String(),
    Type.Object({
      value: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      confidence: Type.Optional(Type.Number()),
      p_null: Type.Optional(Type.Number()),
    }),
  ),
});

// The Workers AI REST API wraps the model's output in `{ result, success, errors }`; other routes return it bare.
const ClairicResponseSchema = Type.Union([
  ClairicAnswersSchema,
  Type.Object({ result: ClairicAnswersSchema }),
]);

export async function askClairic<Key extends string>(
  clairic: ClefConfig,
  state: string,
  fields: Record<Key, ClairicTextField>,
): Promise<Record<Key, ClairicAnswer>> {
  const response = await fetch(clairic.url, {
    method: "POST",
    headers: {
      // Makes an Access-protected gateway answer 401 instead of redirecting to its login page.
      "X-Requested-With": "xmlhttprequest",
      "content-type": "application/json",
      "user-agent": USER_AGENT,
      ...(await authHeaders(clairic)),
    },
    body: JSON.stringify({
      model: clairic.model ?? "clairic",
      state: redactSecrets(state),
      fields,
    }),
    signal: AbortSignal.timeout(CLAIRIC_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Clairic returned ${response.status}`);
  }

  const body = Value.Parse(ClairicResponseSchema, await response.json());
  const { answers } = "result" in body ? body.result : body;
  // SAFETY: the loop below sets every key of fields.
  const result = {} as Record<Key, ClairicAnswer>;

  // SAFETY: Object.keys of a Record<Key, …> lists exactly its keys.
  for (const key of Object.keys(fields) as Key[]) {
    const answer = answers[key];

    result[key] = {
      value: answer?.value ?? undefined,
      confidence: answer?.confidence ?? 0,
      pNull: answer?.p_null ?? 1,
    };
  }

  return result;
}
