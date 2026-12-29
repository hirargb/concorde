#!/usr/bin/env node
import * as fs from "node:fs";
import { parseArgs } from "node:util";

import { runCommand } from "../src/command.ts";
import { mergeShards } from "../src/mergeShards.ts";
import { printReport, printSummary } from "../src/reporting/terminal.ts";

await runCommand(async () => {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { json: { type: "string" } },
  });
  const report = mergeShards(positionals.map((file) => JSON.parse(fs.readFileSync(file, "utf8"))));
  if (values.json !== undefined) fs.writeFileSync(values.json, JSON.stringify(report));
  printReport(report);
  printSummary(report);
  return report.ok;
});
