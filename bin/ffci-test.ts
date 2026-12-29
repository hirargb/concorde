#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

import { runCommand, seconds } from "../src/command.ts";
import { cacheDirectory } from "../src/project/settings.ts";
import { readCodeVersion } from "../src/reporting/git.ts";
import {
  addToSummary,
  formatAnnotations,
  formatSummary,
  toAnnotations,
} from "../src/reporting/github.ts";
import { addToHistory, toHistoryEntry } from "../src/reporting/history.ts";
import type { FileResult } from "../src/results.ts";
import { runTests } from "../src/runTests.ts";

const MAX_CONSOLE_LINES = 20;

function printFile({ file, runner, tests, error, console: lines }: FileResult): void {
  if (runner === "vitest")
    console.log(`CHECKED with vitest, because ffci cannot run or confirm it: ${file}`);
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

await runCommand(async () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      root: { type: "string", default: "." },
      config: { type: "string" },
      workers: { type: "string" },
      json: { type: "string" },
      "no-confirm": { type: "boolean", default: false },
      changed: { type: "boolean", default: false },
      why: { type: "boolean", default: false },
      retry: { type: "string" },
    },
  });
  const root = path.resolve(values.root);
  const json = values.json && path.resolve(values.json);
  // A config may read files relative to the project, as vitest allows.
  process.chdir(root);
  const version = readCodeVersion(root);
  const report = await runTests({
    root,
    confirm: !values["no-confirm"],
    changed: values.changed,
    ...(values.retry !== undefined && { retry: Number(values.retry) }),
    filter: positionals,
    ...(values.config !== undefined && { configFile: values.config }),
    ...(values.workers !== undefined && { workers: Number(values.workers) }),
  });
  if (json) fs.writeFileSync(json, JSON.stringify(report));

  report.files.forEach(printFile);
  for (const { file, test } of report.staleDeferrals) {
    console.log(`NOTE this test passes here now, remove it from workerdOnly: ${file} > ${test}`);
  }
  if (report.selectionProblem) {
    console.log(
      `NOTE every file ran, because the changes are not known: ${report.selectionProblem}`,
    );
  }
  if (values.why) {
    for (const [file, reason] of report.reasons) console.log(`RAN ${file}: ${reason}`);
  }
  const reused = report.files.filter(({ isReused }) => isReused).length;
  if (reused > 0) {
    console.log(`${reused} files did not run: they passed before, and no change affects them.`);
  }
  for (const { file, tests } of report.files) {
    for (const { name, status, retries = 0 } of tests) {
      if (status === "passed" && retries > 0) {
        console.log(`FLAKY passed after ${retries} more tries: ${file} > ${name}`);
      }
    }
  }
  if (process.env["GITHUB_ACTIONS"]) {
    for (const line of formatAnnotations(toAnnotations(report))) console.log(line);
    addToSummary(formatSummary(report));
  }
  addToHistory(cacheDirectory(root), toHistoryEntry(report, await version));
  const { passed, failed, skipped, deferred } = report.counts;
  console.log(
    `${report.ok ? "PASS" : "FAIL"} ${report.files.length} files, ${passed} passed, ` +
      `${failed} failed, ${skipped} skipped, ${deferred} deferred to workerd. ` +
      `build ${seconds(report.buildMs)}s, total ${seconds(report.totalMs)}s`,
  );
  return report.ok;
});
