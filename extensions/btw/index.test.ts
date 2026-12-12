import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CONFIG_CHANNEL, type ConfigRequest } from "../shared/config.ts";

type Handler = (args: string, context: unknown) => Promise<void>;

const agentDirectory = mkdtempSync(join(tmpdir(), "btw-"));

// The extension reads these variables when it loads, so they are set before the import. Rex 1.0 sets REX_BLOCK but
// no longer REX_SESSION.
process.env.PI_CODING_AGENT_DIR = agentDirectory;
process.env.REX_BLOCK = "block:parent";
delete process.env.REX_SESSION;
delete process.env.HERDR_ENV;

const { default: btw } = await import("./index.ts");

function setup() {
  const commands = new Map<string, Handler>();
  const execCalls: { program: string; args: string[] }[] = [];
  const notifications: { message: string; level: string }[] = [];

  // SAFETY: /btw uses only these members of the extension API.
  const pi = {
    on: () => undefined,
    registerCommand: (name: string, options: { handler: Handler }) => {
      commands.set(name, options.handler);
    },
    exec: async (program: string, args: string[]) => {
      execCalls.push({ program, args });

      return { code: 0, stdout: "{}", stderr: "", killed: false };
    },
    getThinkingLevel: () => "medium",
    events: {
      emit: (channel: string, request: ConfigRequest) => {
        if (channel === CONFIG_CHANNEL) {
          request.contribute({ btw: { backend: "rex" } });
        }
      },
    },
  } as unknown as ExtensionAPI;

  btw(pi);

  const context = {
    mode: "tui",
    cwd: "/work",
    model: { provider: "provider", id: "model" },
    sessionManager: {
      getSessionFile: () => "/sessions/parent.jsonl",
      getSessionId: () => "parent-session",
    },
    ui: {
      notify: (message: string, level: string) => {
        notifications.push({ message, level });
      },
    },
  };

  const handler = commands.get("btw");

  if (!handler) {
    throw new Error("/btw was not registered");
  }

  return {
    ask: (question: string) => handler(question, context),
    execCalls,
    notifications,
  };
}

test("splits the parent block in Rex without REX_SESSION", async () => {
  const { ask, execCalls, notifications } = setup();
  const question = "Why does the parser drop the last line?";

  await ask(question);

  assert.deepEqual(notifications, []);
  assert.equal(execCalls.length, 1);

  const { program, args } = execCalls[0];
  assert.equal(program, "rex");
  assert.ok(!args.includes("--session"));

  const separator = args.indexOf("--");
  assert.deepEqual(args.slice(0, separator), [
    "split",
    "--block",
    "block:parent",
    "--split=right",
    "--ratio",
    "50",
    "--focus=false",
    "--cwd",
    "/work",
    "--json",
  ]);

  const command = args.slice(separator + 1);
  assert.equal(command[0], "env");
  assert.ok(command.includes("BTW_PARENT_PANE_ID=block:parent"));
  assert.ok(command.includes(`BTW_QUESTION=${question}`));
  assert.equal(
    command.at(-1),
    "Answer the side question in the attached file.",
  );

  const questionPath = command.at(-2)?.replace(/^@/, "") ?? "";
  assert.ok(questionPath.startsWith(join(agentDirectory, "btw", "questions")));
  assert.equal(readFileSync(questionPath, "utf8"), question);
});

test("keeps a long question off Pi's command line", async () => {
  const { ask, execCalls } = setup();
  const question = "Long question line. ".repeat(200);

  await ask(question);

  const args = execCalls[0].args;
  const command = args.slice(args.indexOf("--") + 1);
  const piArguments = command.slice(command.indexOf("pi") + 1);

  for (const argument of piArguments) {
    assert.ok(argument.length < 500, `argument too long: ${argument.length}`);
  }
});
