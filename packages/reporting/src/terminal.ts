import type { RunReport } from "#runner/runTests";
import { seconds } from "#shared/command";
import { type FileResult, labelOf } from "#shared/results";

const MAX_CONSOLE_LINES = 20;

/** Prints what a person needs from a run: the failures, the notes, and one line at the end. */
export function printReport(report: RunReport, { why = false } = {}): void {
  report.files.forEach(printFile);
  for (const { file, test } of report.staleDeferrals) {
    console.log(`NOTE this test passes here now, remove it from workerdOnly: ${file} > ${test}`);
  }
  for (const problem of report.vitestProjects) {
    console.log(`NOTE vitest runs this project, because ${problem}`);
  }
  if (report.selectionProblem) {
    console.log(
      `NOTE every file ran, because the changes are not known: ${report.selectionProblem}`,
    );
  }
  for (const limit of report.missedLimits) console.log(`FAIL coverage of ${limit}`);
  if (why) for (const [file, reason] of report.reasons) console.log(`RAN ${file}: ${reason}`);
  const reused = report.files.filter(({ isReused }) => isReused).length;
  if (reused > 0) {
    console.log(`${reused} files did not run: they passed before, and no change affects them.`);
  }
  for (const result of report.files) {
    for (const { name, status, retries = 0 } of result.tests) {
      if (status === "passed" && retries > 0) {
        console.log(`FLAKY passed after ${retries} more tries: ${labelOf(result)} > ${name}`);
      }
    }
  }
}

type Result = Pick<
  RunReport,
  "ok" | "shard" | "files" | "allFiles" | "counts" | "buildMs" | "totalMs"
>;

export function formatResult(report: Result): string {
  const { ok, shard, files, allFiles, buildMs, totalMs } = report;
  const { passed, failed, skipped, deferred } = report.counts;
  const part = shard
    ? `part ${shard.index} of ${shard.count}, ${files.length} of ${allFiles.length} files`
    : `${files.length} files`;
  return (
    `${ok ? "PASS" : "FAIL"} ${part}, ${passed} passed, ${failed} failed, ${skipped} skipped` +
    `${deferred === 0 ? "" : `, ${deferred} deferred to workerd`}. ` +
    `build ${seconds(buildMs)}s, total ${seconds(totalMs)}s`
  );
}

export function printSummary(report: RunReport): void {
  console.log(formatResult(report));
}

function printFile(result: FileResult): void {
  const { runner, tests, error, console: lines } = result;
  const file = labelOf(result);
  if (runner === "vitest") {
    console.log(`CHECKED with vitest, because ffci cannot run or confirm it: ${file}`);
  }
  if (error) console.log(`FAIL ${file}\n${error}`);
  else if (tests.length === 0) console.log(`FAIL ${file}\nno tests in this file`);
  for (const { name, status, detail } of tests) {
    if (status === "failed") console.log(`FAIL ${file} > ${name}\n${detail}`);
    if (status === "deferred") console.log(`DEFERRED to workerd: ${file} > ${name}\n  ${detail}`);
  }
  const hasFailed = error !== null || tests.some(({ status }) => status === "failed");
  if (!hasFailed || lines.length === 0) return;
  console.log("  console:");
  for (const line of lines.slice(-MAX_CONSOLE_LINES)) console.log(`    ${line}`);
}
