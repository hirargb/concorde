import { ProjectError } from "./errors.ts";

const CANCEL_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export const seconds = (ms: number) => (ms / 1000).toFixed(2);

/**
 * Runs a command and sets the exit code. It never calls process.exit at the end, because that drops
 * output that is still in a pipe.
 */
export async function runCommand(
  command: (cancelled: AbortSignal) => Promise<boolean>,
): Promise<void> {
  const controller = new AbortController();
  for (const signal of CANCEL_SIGNALS) {
    process.once(signal, () => {
      controller.abort();
      process.exit(130);
    });
  }
  try {
    process.exitCode = (await command(controller.signal)) ? 0 : 1;
  } catch (error) {
    if (!(error instanceof ProjectError)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}
