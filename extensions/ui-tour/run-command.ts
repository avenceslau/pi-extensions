import { spawn } from "node:child_process";

const TIMEOUT_MINUTES = 10;
const MS_PER_MINUTE = 60_000;

interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal | undefined;
}

export async function runCommand(
  command: string,
  args: string[],
  { signal, ...options }: RunOptions = {},
): Promise<Buffer> {
  const timeout = AbortSignal.timeout(TIMEOUT_MINUTES * MS_PER_MINUTE);

  const child = spawn(command, args, {
    ...options,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const output: Buffer[] = [];
  const errors: Buffer[] = [];

  child.stdout.on("data", (chunk: Buffer) => output.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => errors.push(chunk));

  const code = await new Promise<number | null>((resolve, reject) => {
    child.on("error", (error) => {
      const isTimeout = timeout.aborted && !signal?.aborted;

      reject(
        isTimeout
          ? new Error(
              `${command} did not finish within ${TIMEOUT_MINUTES} minutes`,
            )
          : error,
      );
    });
    child.on("close", resolve);
  });

  if (code !== 0) {
    const details = [Buffer.concat(errors), Buffer.concat(output)]
      .map((part) => part.toString("utf8").trim())
      .find(Boolean);

    throw new Error(`${command} ${args[0] ?? ""} failed: ${details ?? code}`);
  }

  return Buffer.concat(output);
}

export async function runText(
  command: string,
  args: string[],
  options: RunOptions = {},
): Promise<string> {
  const output = await runCommand(command, args, options);

  return output.toString("utf8").trim();
}

export async function isInstalled(command: string): Promise<boolean> {
  try {
    await runCommand("which", [command]);

    return true;
  } catch {
    return false;
  }
}
