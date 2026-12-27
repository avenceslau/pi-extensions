import type { Readable, Writable } from "node:stream";
import { type Static, type TSchema, Type } from "typebox";
import { parseJson, parseValue } from "./parse-json.ts";

const MessageSchema = Type.Object({
  id: Type.Optional(Type.Integer()),
  method: Type.Optional(Type.String()),
  params: Type.Optional(Type.Unknown()),
  result: Type.Optional(Type.Unknown()),
  error: Type.Optional(Type.Object({ message: Type.String() })),
});

type Message = Static<typeof MessageSchema>;

const TargetSchema = Type.Object({ targetId: Type.String() });
const SessionSchema = Type.Object({ sessionId: Type.String() });

type JsonValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** Parameters are sent as JSON; a property that is undefined is left out. */
export type CommandParams = { readonly [key: string]: JsonValue };

interface PendingCommand {
  resolve(result: Message["result"]): void;
  reject(error: Error): void;
}

type EventListener = (params: Message["params"]) => void;

const BROWSER_COMMAND = /^(Target|Browser)\./;

/**
 * A Chrome DevTools Protocol connection over the pipes that Chrome opens with
 * --remote-debugging-pipe. Messages are JSON, each ending in a NUL byte.
 */
export class CdpConnection {
  private nextId = 1;
  private unread = "";
  private closed = false;
  private sessionId: string | undefined;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly listeners = new Map<string, Set<EventListener>>();
  private readonly toBrowser: Writable;

  constructor(toBrowser: Writable, fromBrowser: Readable) {
    this.toBrowser = toBrowser;
    fromBrowser.setEncoding("utf8");
    fromBrowser.on("data", (chunk: string) => this.read(chunk));
    fromBrowser.on("close", () => this.rejectPending());
    // Chrome closes its end first when it exits; pending commands are rejected on close.
    toBrowser.on("error", () => this.rejectPending());
  }

  async openPage(): Promise<void> {
    const { targetId } = await this.send(
      "Target.createTarget",
      { url: "about:blank" },
      TargetSchema,
    );

    const { sessionId } = await this.send(
      "Target.attachToTarget",
      { targetId, flatten: true },
      SessionSchema,
    );

    this.sessionId = sessionId;
  }

  /** Sends a command whose reply nothing reads. */
  async run(method: string, params: CommandParams = {}): Promise<void> {
    await this.request(method, params, () => undefined);
  }

  /** Sends a command and checks its reply against the shape the caller expects. */
  send<Schema extends TSchema>(
    method: string,
    params: CommandParams,
    reply: Schema,
  ): Promise<Static<Schema>> {
    return this.request(method, params, (result) =>
      parseValue(reply, result, `The ${method} reply`),
    );
  }

  sendIgnoringErrors(method: string, params: CommandParams): void {
    // An awaited command reports the same exit to the caller.
    this.run(method, params).catch(() => undefined);
  }

  private request<Result>(
    method: string,
    params: CommandParams,
    parse: (result: Message["result"]) => Result,
  ): Promise<Result> {
    if (this.closed) {
      return Promise.reject(
        new Error(`The browser exited; could not send ${method}`),
      );
    }

    const id = this.nextId;
    this.nextId += 1;

    return new Promise<Result>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (result) => {
          try {
            resolve(parse(result));
          } catch (error) {
            reject(error);
          }
        },
        reject,
      });

      const sessionId = BROWSER_COMMAND.test(method)
        ? undefined
        : this.sessionId;

      this.toBrowser.write(
        `${JSON.stringify({ id, method, params, sessionId })}\0`,
      );
    });
  }

  /** Calls the listener with each event's parameters, once they have the expected shape. */
  on<Schema extends TSchema>(
    event: string,
    schema: Schema,
    listener: (params: Static<Schema>) => void,
  ): () => void {
    const checked: EventListener = (params) => {
      listener(parseValue(schema, params, `The ${event} event`));
    };

    const listeners = this.listeners.get(event) ?? new Set();

    listeners.add(checked);
    this.listeners.set(event, listeners);

    return () => listeners.delete(checked);
  }

  once<Schema extends TSchema>(
    event: string,
    schema: Schema,
  ): Promise<Static<Schema>> {
    return new Promise((resolve) => {
      const stop = this.on(event, schema, (params) => {
        stop();
        resolve(params);
      });
    });
  }

  private read(chunk: string): void {
    const messages = (this.unread + chunk).split("\0");
    this.unread = messages.pop() ?? "";

    for (const message of messages) {
      this.receive(parseJson(MessageSchema, message, "A DevTools message"));
    }
  }

  private receive(message: Message): void {
    if (message.method) {
      for (const listener of this.listeners.get(message.method) ?? []) {
        listener(message.params ?? {});
      }

      return;
    }

    if (message.id === undefined) {
      return;
    }

    const command = this.pending.get(message.id);
    this.pending.delete(message.id);

    if (message.error) {
      command?.reject(new Error(message.error.message));
    } else {
      command?.resolve(message.result);
    }
  }

  private rejectPending(): void {
    this.closed = true;

    for (const command of this.pending.values()) {
      command.reject(new Error("The browser exited"));
    }

    this.pending.clear();
  }
}
