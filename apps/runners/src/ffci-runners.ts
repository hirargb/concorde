#!/usr/bin/env node
import * as NodeUtil from "node:util";

import { runCommand } from "#shared/command";
import { ProjectError } from "#shared/errors";

import { GitHub } from "./github.ts";
import { Records } from "./records.ts";
import { RunnerPool } from "./runnerPool.ts";
import { RUNNER_RELEASE } from "./runnerRelease.ts";
import { SandboxHost } from "./sandboxHost.ts";
import { readRunnerSettings } from "./settings.ts";

function secret(name: string): string {
  const value = process.env[name];
  if (!value) throw new ProjectError(`set ${name}`);
  return value;
}

await runCommand(async (signal) => {
  const { values, positionals } = NodeUtil.parseArgs({
    allowPositionals: true,
    options: { remove: { type: "boolean", default: false } },
  });
  const [file] = positionals;
  if (!file) throw new ProjectError("usage: ffci-runners <settings.json> [--remove]");
  const settings = readRunnerSettings(file);
  const pool = new RunnerPool({
    host: new SandboxHost(settings.sandboxUrl, secret("FFCI_SANDBOX_TOKEN")),
    github: new GitHub(settings.githubUrl, secret("FFCI_GITHUB_TOKEN")),
    records: new Records(settings.directory),
    release: RUNNER_RELEASE,
    labels: settings.labels,
    signal,
    log: (line) => console.log(`${new Date().toISOString()} ${line}`),
  });
  if (values.remove) {
    const isEmpty = await pool.removeAll();
    console.log(isEmpty ? "Every machine is deleted" : "Some machines are left, run it again");
    return isEmpty;
  }
  await pool.run(settings.repositories);
  return true;
});
