#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

import { runCommand, seconds } from "../src/command.ts";
import type { FileResult } from "../src/results.ts";
import { runTests } from "../src/runTests.ts";

const MAX_CONSOLE_LINES = 20;

function printFile({ file, tests, error, console: lines }: FileResult): void {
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
      workers: { type: "string" },
      json: { type: "string" },
    },
  });
  const report = await runTests({
    root: path.resolve(values.root),
    filter: positionals,
    ...(values.workers !== undefined && { workers: Number(values.workers) }),
  });
  if (values.json) fs.writeFileSync(values.json, JSON.stringify(report));

  report.files.forEach(printFile);
  for (const { file, test } of report.staleDeferrals) {
    console.log(`NOTE this test passes here now, remove it from workerdOnly: ${file} > ${test}`);
  }
  const { passed, failed, skipped, deferred } = report.counts;
  console.log(
    `${report.ok ? "PASS" : "FAIL"} ${report.files.length} files, ${passed} passed, ` +
      `${failed} failed, ${skipped} skipped, ${deferred} deferred to workerd. ` +
      `build ${seconds(report.buildMs)}s, total ${seconds(report.totalMs)}s`,
  );
  return report.ok;
});
