#!/usr/bin/env node
import * as NodeFS from "node:fs";

import { compareReports } from "#runner/compareReports";
import { runCommand } from "#shared/command";
import { ProjectError } from "#shared/errors";

const readJson = (file: string) => JSON.parse(NodeFS.readFileSync(file, "utf8"));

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
