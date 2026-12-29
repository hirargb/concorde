#!/usr/bin/env node
import * as path from "node:path";

import { runCommand, seconds } from "../src/command.ts";
import { runPipeline } from "../src/pipeline.ts";

const LABELS = { passed: "ok       ", unchanged: "unchanged", failed: "FAIL     " };

await runCommand(async (cancelled) => {
  const root = path.resolve(process.argv[2] ?? ".");
  const { ok, steps, durationMs } = await runPipeline(root, cancelled);
  for (const { name, status, output } of steps) {
    if (status === "failed") console.log(`--- ${name}\n${output.trimEnd()}\n`);
  }
  for (const { name, status, durationMs } of steps) {
    console.log(`${LABELS[status]} ${seconds(durationMs).padStart(6)}s  ${name}`);
  }
  console.log(`${ok ? "PASS" : "FAIL"} in ${seconds(durationMs)}s`);
  return ok;
});
