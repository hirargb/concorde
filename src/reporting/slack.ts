import type { HistoryEntry, PipelineEntry } from "./history.ts";

const TIMEOUT_MS = 5_000;

/** Tells about a failure, and about the first pass after one on the same branch. */
export function messageFor(
  project: string,
  entry: PipelineEntry,
  earlier: readonly HistoryEntry[],
): string | null {
  const isSameBranch = ({ code }: HistoryEntry) => code?.branch === entry.code?.branch;
  const previous = earlier.findLast((other) => other.kind === "steps" && isSameBranch(other));
  if (entry.ok && previous?.ok !== false) return null;
  const { commit = "", branch = "no branch" } = entry.code ?? {};
  const failed = entry.steps.filter(({ status }) => status === "failed").map(({ name }) => name);
  const result = entry.ok ? "passes again" : `failed: ${failed.join(", ")}`;
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
  const link = GITHUB_RUN_ID
    ? `\n${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
    : "";
  return `${project}, ${branch} ${commit.slice(0, 9)}: CI ${result}${link}`;
}

/** Sends a text to a Slack webhook. Returns the problem, because a message never fails a run. */
export async function sendToSlack(webhook: string, text: string): Promise<string | null> {
  try {
    const response = await fetch(webhook, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return response.ok ? null : `Slack answered with ${response.status}`;
  } catch (error) {
    // The address is a secret, and the text of some errors has it.
    return `Slack did not answer (${error instanceof Error ? error.name : "unknown"})`;
  }
}
