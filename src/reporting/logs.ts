import * as fs from "node:fs";
import * as path from "node:path";

const MAX_RUNS = 100;

const logsDirectory = (cache: string) => path.join(cache, "logs");
const toFileName = (step: string) => `${step.replaceAll(/[^\w-]+/g, "-")}.log`;

/** Keeps the output of the steps of one run, and forgets the oldest runs. */
export function saveLogs(
  cache: string,
  at: string,
  steps: readonly { readonly name: string; readonly output: string }[],
): void {
  try {
    const directory = path.join(logsDirectory(cache), at.replaceAll(":", "-"));
    fs.mkdirSync(directory, { recursive: true });
    for (const { name, output } of steps) {
      fs.writeFileSync(path.join(directory, toFileName(name)), output);
    }
    const runs = fs.readdirSync(logsDirectory(cache)).sort();
    for (const run of runs.slice(0, -MAX_RUNS)) {
      fs.rmSync(path.join(logsDirectory(cache), run), { recursive: true, force: true });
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
  if (!fs.existsSync(directory)) return [];
  const wanted = text.toLowerCase();
  return fs
    .globSync("*/*.log", { cwd: directory })
    .sort()
    .reverse()
    .flatMap((place) =>
      fs
        .readFileSync(path.join(directory, place), "utf8")
        .split("\n")
        .filter((line) => line.toLowerCase().includes(wanted))
        .map((line) => ({ place: place.replace(/\.log$/, ""), text: line })),
    );
}
