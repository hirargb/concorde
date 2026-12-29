#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { cacheDirectory } from "#project/settings";
import { parseShard } from "#project/shard";
import { readCodeVersion } from "#reporting/git";
import { addToSummary, formatAnnotations, formatSummary, toAnnotations } from "#reporting/github";
import { addToHistory, toHistoryEntry } from "#reporting/history";
import { printReport, printSummary } from "#reporting/terminal";
import { runTests } from "#runner/runTests";
import { runCommand } from "#shared/command";

await runCommand(async () => {
  const { values, positionals } = NodeUtil.parseArgs({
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
  const root = NodePath.resolve(values.root);
  const json = values.json && NodePath.resolve(values.json);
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
  if (json) NodeFS.writeFileSync(json, JSON.stringify(report));

  printReport(report, { why: values.why });
  if (process.env["GITHUB_ACTIONS"]) {
    for (const line of formatAnnotations(toAnnotations(report))) console.log(line);
    addToSummary(formatSummary(report));
  }
  addToHistory(cacheDirectory(root), toHistoryEntry(report, await version));
  printSummary(report);
  return report.ok;
});
