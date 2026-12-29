#!/usr/bin/env node
import * as path from "node:path";
import { parseArgs } from "node:util";

import { runCommand, seconds } from "../src/command.ts";
import { cacheDirectory } from "../src/project/settings.ts";
import { findFlakyTests, type HistoryEntry, readHistory } from "../src/reporting/history.ts";
import { searchLogs } from "../src/reporting/logs.ts";

const MAX_LINES = 100;

function printRuns(entries: readonly HistoryEntry[], count: number): void {
  for (const entry of entries.slice(-count)) {
    const { at, ok, durationMs, code } = entry;
    const what =
      entry.kind === "tests"
        ? `${Object.keys(entry.files).length} files ran, ${entry.failed.length} failures`
        : entry.steps.map(({ name, durationMs }) => `${name} ${seconds(durationMs)}s`).join(", ");
    const version = code ? `${code.branch} ${code.commit.slice(0, 9)}` : "no git";
    const time = at.slice(0, 16).replace("T", " ");
    console.log(`${time} ${ok ? "PASS" : "FAIL"} ${seconds(durationMs)}s  ${version}  ${what}`);
  }
}

function printSlowestFiles(entries: readonly HistoryEntry[]): void {
  const times = new Map<string, number[]>();
  for (const entry of entries) {
    if (entry.kind !== "tests") continue;
    for (const [file, ms] of Object.entries(entry.files)) {
      times.set(file, [...(times.get(file) ?? []), ms]);
    }
  }
  const median = (values: readonly number[]) =>
    values.toSorted((a, b) => a - b)[values.length >> 1] ?? 0;
  const slowest = [...times]
    .map(([file, values]) => ({ file, all: median(values), last: values.at(-1) ?? 0 }))
    .sort((a, b) => b.all - a.all)
    .slice(0, 10);
  for (const { file, all, last } of slowest) {
    console.log(`  median ${seconds(all)}s, last ${seconds(last)}s  ${file}`);
  }
}

await runCommand(async () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { grep: { type: "string" }, runs: { type: "string", default: "20" } },
  });
  const cache = cacheDirectory(path.resolve(positionals[0] ?? "."));
  if (values.grep !== undefined) {
    const lines = searchLogs(cache, values.grep);
    for (const { place, text } of lines.slice(0, MAX_LINES)) console.log(`${place}: ${text}`);
    if (lines.length > MAX_LINES) console.log(`and ${lines.length - MAX_LINES} more lines`);
    return lines.length > 0;
  }
  const entries = readHistory(cache);
  if (entries.length === 0) {
    console.log("no runs yet");
    return true;
  }
  printRuns(entries, Number(values.runs));
  const flaky = findFlakyTests(entries);
  console.log(flaky.length === 0 ? "\nNo flaky tests found." : "\nFlaky tests:");
  for (const { name, times, lastAt } of flaky) {
    console.log(`  ${times} times, last ${lastAt.slice(0, 10)}  ${name}`);
  }
  console.log("\nSlowest test files:");
  printSlowestFiles(entries);
  const total = entries.reduce((sum, { durationMs }) => sum + durationMs, 0);
  console.log(`\n${entries.length} runs since ${entries[0]?.at.slice(0, 10)}, ${seconds(total)}s`);
  return true;
});
