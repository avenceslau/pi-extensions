import { type Static, Type } from "typebox";
import { launchHeadlessBrowser } from "./browser.ts";
import type { Size } from "./plan.ts";

export interface TextRequest {
  text: string;
  size: number;
  minSize: number;
  weight: number;
  width: number;
  maxLines: number;
}

const FittedTextSchema = Type.Object({
  lines: Type.Array(Type.String()),
  size: Type.Number(),
});

export type FittedText = Static<typeof FittedTextSchema>;

const EvaluationSchema = Type.Object({
  result: Type.Object({ value: Type.Array(FittedTextSchema) }),
});

const BLANK_PAGE: Size = { width: 320, height: 320 };

/** Bloodshot shortens a line that is even a pixel too wide, and its letters differ slightly in width. */
const USABLE_WIDTH_SHARE = 0.97;

function fitScript(requests: TextRequest[]): string {
  return `${JSON.stringify(requests)}.map((request) => {
    const context = document.createElement("canvas").getContext("2d");
    const usableWidth = request.width * ${USABLE_WIDTH_SHARE};
    const wrap = (size) => {
      context.font = request.weight + " " + size + "px system-ui, sans-serif";
      const lines = [""];
      for (const word of request.text.split(/\\s+/)) {
        const line = (lines.at(-1) + " " + word).trim();
        if (context.measureText(line).width <= usableWidth || lines.at(-1) === "") {
          lines[lines.length - 1] = line;
        } else {
          lines.push(word);
        }
      }
      return lines;
    };
    let size = request.size;
    let lines = wrap(size);
    while (lines.length > request.maxLines && size > request.minSize) {
      size -= 1;
      lines = wrap(size);
    }
    return { lines: lines.slice(0, request.maxLines), size };
  })`;
}

/** Breaks texts into lines, shrinking the ones that need too many. */
export async function fitTexts(
  browser: string,
  requests: TextRequest[],
): Promise<FittedText[]> {
  const { connection, close } = await launchHeadlessBrowser(
    browser,
    BLANK_PAGE,
  );

  try {
    const { result } = await connection.send(
      "Runtime.evaluate",
      { expression: fitScript(requests), returnByValue: true },
      EvaluationSchema,
    );

    return result.value;
  } finally {
    await close();
  }
}
