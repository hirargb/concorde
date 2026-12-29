import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const MAX_RUNS = 100;

const logsDirectory = (cache: string) => NodePath.join(cache, "logs");
const toFileName = (step: string) => `${step.replaceAll(/[^\w-]+/g, "-")}.log`;

/** Keeps the output of the steps of one run, and forgets the oldest runs. */
export function saveLogs(
  cache: string,
  at: string,
  steps: readonly { readonly name: string; readonly output: string }[],
): void {
  try {
    const directory = NodePath.join(logsDirectory(cache), at.replaceAll(":", "-"));
    NodeFS.mkdirSync(directory, { recursive: true });
    for (const { name, output } of steps) {
      NodeFS.writeFileSync(NodePath.join(directory, toFileName(name)), output);
    }
    const runs = NodeFS.readdirSync(logsDirectory(cache)).sort();
    for (const run of runs.slice(0, -MAX_RUNS)) {
      NodeFS.rmSync(NodePath.join(logsDirectory(cache), run), { recursive: true, force: true });
    }
  } catch {
    // The logs are only for people.
  }
}

export interface LogLine {
  /** The run and the step. */
  readonly place: string;
  readonly text: string;
}

/** Finds a text in the logs of all runs. The newest run is first. */
export function searchLogs(cache: string, text: string): LogLine[] {
  const directory = logsDirectory(cache);
  if (!NodeFS.existsSync(directory)) return [];
  const wanted = text.toLowerCase();
  return NodeFS.globSync("*/*.log", { cwd: directory })
    .sort()
    .reverse()
    .flatMap((place) =>
      NodeFS.readFileSync(NodePath.join(directory, place), "utf8")
        .split("\n")
        .filter((line) => line.toLowerCase().includes(wanted))
        .map((line) => ({ place: place.replace(/\.log$/, ""), text: line })),
    );
}
