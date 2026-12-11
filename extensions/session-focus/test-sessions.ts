// Session file lines in Pi's JSONL format, for tests.

export function toolCallLine(
  id: string,
  name: string,
  input: { command?: string },
): string {
  return JSON.stringify({
    type: "message",
    message: {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id,
          name,
          arguments: input,
        },
      ],
    },
  });
}

export function toolResultLine(
  id: string,
  toolName: string,
  text: string,
  isError = false,
): string {
  return JSON.stringify({
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: id,
      toolName,
      content: [{ type: "text", text }],
      isError,
    },
  });
}

export function focusLine(focus: Record<string, string>): string {
  return JSON.stringify({
    type: "custom",
    customType: "session-focus",
    data: focus,
  });
}

export function onBranch(
  line: string,
  id: string,
  parentId: string | null,
): string {
  return JSON.stringify({ ...JSON.parse(line), id, parentId });
}
