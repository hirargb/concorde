#!/usr/bin/env node
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";

import { printReport, printSummary } from "#reporting/terminal";
import { mergeShards } from "#runner/mergeShards";
import { runCommand } from "#shared/command";

await runCommand(async () => {
  const { values, positionals } = NodeUtil.parseArgs({
    allowPositionals: true,
    options: { json: { type: "string" } },
  });
  const report = mergeShards(
    positionals.map((file) => JSON.parse(NodeFS.readFileSync(file, "utf8"))),
  );
  if (values.json !== undefined) NodeFS.writeFileSync(values.json, JSON.stringify(report));
  printReport(report);
  printSummary(report);
  return report.ok;
});
