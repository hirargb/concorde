#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

import { runCommand } from "../src/command.ts";
import { cacheDirectory } from "../src/project/settings.ts";
import { parseShard } from "../src/project/shard.ts";
import { readCodeVersion } from "../src/reporting/git.ts";
import {
  addToSummary,
  formatAnnotations,
  formatSummary,
  toAnnotations,
} from "../src/reporting/github.ts";
import { addToHistory, toHistoryEntry } from "../src/reporting/history.ts";
import { printReport, printSummary } from "../src/reporting/terminal.ts";
import { runTests } from "../src/runTests.ts";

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
      shard: { type: "string" },
      coverage: { type: "boolean", default: false },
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
    coverage: values.coverage,
    ...(values.retry !== undefined && { retry: Number(values.retry) }),
    ...(values.shard !== undefined && { shard: parseShard(values.shard) }),
    filter: positionals,
    ...(values.config !== undefined && { configFile: values.config }),
    ...(values.workers !== undefined && { workers: Number(values.workers) }),
  });
  if (json) fs.writeFileSync(json, JSON.stringify(report));

  printReport(report, { why: values.why });
  if (process.env["GITHUB_ACTIONS"]) {
    for (const line of formatAnnotations(toAnnotations(report))) console.log(line);
    addToSummary(formatSummary(report));
  }
  addToHistory(cacheDirectory(root), toHistoryEntry(report, await version));
  printSummary(report);
  return report.ok;
});
