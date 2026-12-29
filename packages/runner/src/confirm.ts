import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { CoverageMap } from "#coverage/libraries";
import { requireFromVitest } from "#shared/projectRequire";
import type { FileResult, TestStatus } from "#shared/results";

import type { VitestReport } from "./compareReports.ts";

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
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ffci-vitest-"));
  const clean = () => NodeFS.rmSync(directory, { recursive: true, force: true });
  process.once("exit", clean);
  try {
    const output = NodePath.join(directory, "report.json");
    const command = [
      NodePath.join(
        NodePath.dirname(requireFromVitest(root).resolve("vitest/package.json")),
        "vitest.mjs",
      ),
      "run",
      ...(configFile === undefined ? [] : ["--config", configFile]),
      "--reporter=json",
      `--outputFile=${output}`,
      ...(coverage ? coverageOptions(directory) : ["--coverage.enabled=false"]),
      ...(project === null ? [] : ["--project", project]),
      ...files.map((file) => NodePath.relative(root, NodePath.join(projectRoot, file))),
    ];
    await runNode(root, command);
    if (!NodeFS.existsSync(output)) return [];
    const covered = NodePath.join(directory, "coverage-final.json");
    if (coverage && NodeFS.existsSync(covered)) {
      coverage.merge(JSON.parse(NodeFS.readFileSync(covered, "utf8")));
    }
    const report: VitestReport = JSON.parse(NodeFS.readFileSync(output, "utf8"));
    return report.testResults.map((result) =>
      toFileResult(NodeFS.realpathSync(projectRoot), result),
    );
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
  const child = NodeChildProcess.spawn(process.execPath, command, { cwd: root, stdio: "ignore" });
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
    file: NodePath.relative(root, name),
    runner: "vitest",
    tests,
    error: status === "failed" && !hasFailedTest ? message || "failed in vitest" : null,
    durationMs: 0,
    console: [],
  };
}
