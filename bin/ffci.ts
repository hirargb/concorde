#!/usr/bin/env node
import * as path from "node:path";
import { parseArgs } from "node:util";

import { runCommand, seconds } from "../src/command.ts";
import { runPipeline, type StepResult } from "../src/pipeline.ts";
import { cacheDirectory } from "../src/project/settings.ts";
import { readCodeVersion } from "../src/reporting/git.ts";
import { formatAnnotations, readTypeScriptErrors } from "../src/reporting/github.ts";
import { addToHistory, type PipelineEntry, readHistory } from "../src/reporting/history.ts";
import { holdJob } from "../src/reporting/hold.ts";
import { saveLogs } from "../src/reporting/logs.ts";
import { messageFor, sendToSlack } from "../src/reporting/slack.ts";

const LABELS = { passed: "ok       ", unchanged: "unchanged", failed: "FAIL     " };

function printStep({ name, status, durationMs, cpuMs }: StepResult): void {
  const cpu = cpuMs ? `  (${seconds(cpuMs)}s of processor time)` : "";
  console.log(`${LABELS[status]} ${seconds(durationMs).padStart(6)}s  ${name}${cpu}`);
}

await runCommand(async (signal) => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      all: { type: "boolean", default: false },
      changed: { type: "boolean", default: false },
      hold: { type: "string" },
    },
  });
  const root = path.resolve(positionals[0] ?? ".");
  const cache = cacheDirectory(root);
  const version = readCodeVersion(root);
  const testArguments = values.changed ? ["--changed"] : [];
  const { ok, steps, durationMs } = await runPipeline(root, {
    signal,
    testArguments,
    all: values.all,
  });
  for (const { name, status, output } of steps) {
    if (status !== "failed") continue;
    console.log(`--- ${name}\n${output.trimEnd()}\n`);
    if (!process.env["GITHUB_ACTIONS"]) continue;
    for (const line of formatAnnotations(readTypeScriptErrors(output))) console.log(line);
  }
  steps.forEach(printStep);
  console.log(`${ok ? "PASS" : "FAIL"} in ${seconds(durationMs)}s`);

  const entry: PipelineEntry = {
    kind: "steps",
    at: new Date().toISOString(),
    code: await version,
    ok,
    durationMs: Math.round(durationMs),
    steps: steps.map(({ output: _output, ...step }) => step),
  };
  const webhook = process.env["FFCI_SLACK_WEBHOOK"];
  const message = webhook && messageFor(path.basename(root), entry, readHistory(cache));
  addToHistory(cache, entry);
  saveLogs(cache, entry.at, steps);
  if (message) {
    const problem = await sendToSlack(webhook, message);
    if (problem) console.log(`NOTE ${problem}`);
  }
  if (!ok && values.hold) await holdJob(root, cache, Number(values.hold));
  return ok;
});
