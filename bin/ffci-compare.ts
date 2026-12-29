#!/usr/bin/env node
import * as fs from "node:fs";

import { runCommand } from "../src/command.ts";
import { compareReports } from "../src/compareReports.ts";
import { ProjectError } from "../src/errors.ts";

const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));

await runCommand(async () => {
  const [fastFile, ...vitestFiles] = process.argv.slice(2);
  if (!fastFile || vitestFiles.length === 0) {
    throw new ProjectError("usage: ffci-compare <fast.json> <vitest.json>...");
  }
  const { agreed, differences } = compareReports(readJson(fastFile), vitestFiles.map(readJson));
  console.log(`${agreed} tests agree, ${differences.length} differ`);
  for (const { test, fast, vitest } of differences) {
    console.log(`fast=${fast} vitest=${vitest}  ${test}`);
  }
  return differences.length === 0;
});
