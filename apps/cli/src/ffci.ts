#!/usr/bin/env node
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { cacheDirectory } from "#project/settings";
import { readCodeVersion } from "#reporting/git";
import { formatAnnotations, readTypeScriptErrors } from "#reporting/github";
import { addToHistory, type PipelineEntry, readHistory } from "#reporting/history";
import { holdJob } from "#reporting/hold";
import { saveLogs } from "#reporting/logs";
import { messageFor, sendToSlack } from "#reporting/slack";
import { runCommand, seconds } from "#shared/command";

import { runPipeline, type StepResult } from "./pipeline.ts";

const LABELS = { passed: "ok       ", unchanged: "unchanged", failed: "FAIL     " };

function printStep({ name, status, durationMs, cpuMs }: StepResult): void {
  const cpu = cpuMs ? `  (${seconds(cpuMs)}s of processor time)` : "";
  console.log(`${LABELS[status]} ${seconds(durationMs).padStart(6)}s  ${name}${cpu}`);
}

await runCommand(async (signal) => {
  const { values, positionals } = NodeUtil.parseArgs({
    allowPositionals: true,
    options: {
      all: { type: "boolean", default: false },
      changed: { type: "boolean", default: false },
      hold: { type: "string" },
    },
  });
  const root = NodePath.resolve(positionals[0] ?? ".");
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
  const message = webhook && messageFor(NodePath.basename(root), entry, readHistory(cache));
  addToHistory(cache, entry);
  saveLogs(cache, entry.at, steps);
  if (message) {
    const problem = await sendToSlack(webhook, message);
    if (problem) console.log(`NOTE ${problem}`);
  }
  if (!ok && values.hold) await holdJob(root, cache, Number(values.hold));
  return ok;
});
