import type { Api, Model, Tool, ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

// Asks the side model to answer by calling `tool`, and returns the arguments it called it with.
export async function requestToolCall(
  ctx: ExtensionContext,
  model: Model<Api>,
  request: {
    systemPrompt: string;
    prompt: string;
    tool: Tool;
    signal: AbortSignal;
  },
): Promise<ToolCall["arguments"] | undefined> {
  const response = await ctx.modelRegistry.complete(
    model,
    {
      systemPrompt: request.systemPrompt,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: request.prompt }],
          timestamp: Date.now(),
        },
      ],
      tools: [request.tool],
    },
    { signal: request.signal },
  );

  if (response.stopReason === "error") {
    throw new Error(response.errorMessage ?? "the side model failed");
  }

  const call = response.content.find(
    (part) => part.type === "toolCall" && part.name === request.tool.name,
  );

  return call?.type === "toolCall" ? call.arguments : undefined;
}
