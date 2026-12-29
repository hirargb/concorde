import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { CoverageMap } from "./coverage/libraries.ts";
import type { VitestReport } from "./compareReports.ts";
import { requireFromVitest } from "./projectRequire.ts";
import type { FileResult, TestStatus } from "./results.ts";

/** How to start vitest for one project. */
export interface VitestCommand {
  /** The folder of the main config. */
  readonly root: string;
  readonly configFile?: string;
  readonly project: string | null;
  /** The file names are relative to this folder. */
  readonly projectRoot: string;
  /** Gets the coverage of the files that vitest runs. */
  readonly coverage?: CoverageMap | undefined;
}

/** Vitest itself, for the files that this tool cannot run or that failed. */
export async function runWithVitest(
  { root, configFile, project, projectRoot, coverage }: VitestCommand,
  files: readonly string[],
): Promise<readonly FileResult[]> {
  if (files.length === 0) return [];
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ffci-vitest-"));
  const clean = () => fs.rmSync(directory, { recursive: true, force: true });
  process.once("exit", clean);
  try {
    const output = path.join(directory, "report.json");
    const command = [
      path.join(path.dirname(requireFromVitest(root).resolve("vitest/package.json")), "vitest.mjs"),
      "run",
      ...(configFile === undefined ? [] : ["--config", configFile]),
      "--reporter=json",
      `--outputFile=${output}`,
      ...(coverage ? coverageOptions(directory) : ["--coverage.enabled=false"]),
      ...(project === null ? [] : ["--project", project]),
      ...files.map((file) => path.relative(root, path.join(projectRoot, file))),
    ];
    await runNode(root, command);
    if (!fs.existsSync(output)) return [];
    const covered = path.join(directory, "coverage-final.json");
    if (coverage && fs.existsSync(covered)) {
      coverage.merge(JSON.parse(fs.readFileSync(covered, "utf8")));
    }
    const report: VitestReport = JSON.parse(fs.readFileSync(output, "utf8"));
    return report.testResults.map((result) => toFileResult(fs.realpathSync(projectRoot), result));
  } finally {
    process.off("exit", clean);
    clean();
  }
}

/** Vitest deletes the folder of its reports first, so it must never be the one of the project. */
const coverageOptions = (directory: string) => [
  "--coverage.enabled=true",
  "--coverage.reporter=json",
  "--coverage.reportOnFailure=true",
  "--coverage.clean=false",
  `--coverage.reportsDirectory=${directory}`,
];

function runNode(root: string, command: readonly string[]): Promise<void> {
  const child = spawn(process.execPath, command, { cwd: root, stdio: "ignore" });
  const stop = () => child.kill();
  process.once("exit", stop);
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", () => {
      process.off("exit", stop);
      resolve();
    });
  });
}

const STATUSES: Readonly<Record<string, TestStatus>> = { passed: "passed", failed: "failed" };

function toFileResult(
  root: string,
  { name, status, message, assertionResults }: VitestReport["testResults"][number],
): FileResult {
  const tests = assertionResults.map((test) => ({
    name: test.fullName,
    status: STATUSES[test.status] ?? "skipped",
    durationMs: test.duration ?? 0,
    detail: test.failureMessages?.join("\n") || null,
  }));
  const hasFailedTest = tests.some((test) => test.status === "failed");
  return {
    file: path.relative(root, name),
    runner: "vitest",
    tests,
    error: status === "failed" && !hasFailedTest ? message || "failed in vitest" : null,
    durationMs: 0,
    console: [],
  };
}
