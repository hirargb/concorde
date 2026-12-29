import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { ProjectError } from "./errors.ts";
import {
  cacheDirectory,
  readSettings,
  settingsFile,
  type SetupStep,
  type Step,
} from "./project/settings.ts";

const TEST_COMMAND = path.join(import.meta.dirname, "../bin/ffci-test.ts");

export interface StepResult {
  readonly name: string;
  readonly status: "passed" | "failed" | "unchanged";
  readonly durationMs: number;
  readonly output: string;
}

export interface PipelineReport {
  readonly ok: boolean;
  readonly steps: readonly StepResult[];
  readonly durationMs: number;
}

/** Runs the setup steps in order, and then all other steps of ffci.json at the same time. */
export async function runPipeline(root: string, signal?: AbortSignal): Promise<PipelineReport> {
  const startedAt = performance.now();
  const { before, steps } = readSettings(root);
  if (steps.length === 0) throw new ProjectError(`no steps in ${settingsFile(root)}`);
  fs.mkdirSync(cacheDirectory(root), { recursive: true });

  const results: StepResult[] = [];
  const report = () => ({
    ok: results.every(({ status }) => status !== "failed"),
    steps: results,
    durationMs: performance.now() - startedAt,
  });
  for (const step of before) {
    results.push(await runSetupStep(root, step, signal));
    if (!report().ok) return report();
  }
  results.push(...(await Promise.all(steps.map((step) => runStep(root, step, signal)))));
  return report();
}

async function runSetupStep(
  root: string,
  step: SetupStep,
  signal: AbortSignal | undefined,
): Promise<StepResult> {
  const stampFile = path.join(cacheDirectory(root), `${step.name}.stamp`);
  const stamp = stampOf(root, step);
  if (fs.existsSync(stampFile) && fs.readFileSync(stampFile, "utf8") === stamp) {
    return { name: step.name, status: "unchanged", durationMs: 0, output: "" };
  }
  const result = await runStep(root, step, signal);
  if (result.status === "passed") {
    // The step may have replaced node_modules, and the cache is inside it.
    fs.mkdirSync(cacheDirectory(root), { recursive: true });
    fs.writeFileSync(stampFile, stamp);
  }
  return result;
}

function stampOf(root: string, { run, when }: SetupStep): string {
  const hash = createHash("sha256").update(run);
  for (const name of when) {
    const file = path.join(root, name);
    hash.update(`\0${name}\0`).update(fs.existsSync(file) ? fs.readFileSync(file) : "absent");
  }
  return hash.digest("hex");
}

function runStep(root: string, step: Step, signal: AbortSignal | undefined): Promise<StepResult> {
  const startedAt = performance.now();
  const [command, args] =
    "run" in step
      ? ["/bin/sh", ["-c", step.run]]
      : [process.execPath, ["--no-warnings", TEST_COMMAND, "--root", root]];
  // The step leads its own process group, so a cancelled job also stops what the step started.
  const child = spawn(command, args, {
    cwd: root,
    detached: true,
    env: { ...process.env, CI: "1", FFCI_CACHE: cacheDirectory(root) },
  });
  const stop = () => {
    if (child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
  };
  signal?.addEventListener("abort", stop);

  let output = "";
  const collect = (text: string) => {
    output += text;
  };
  child.stdout.setEncoding("utf8").on("data", collect);
  child.stderr.setEncoding("utf8").on("data", collect);
  return new Promise((resolve) => {
    const finish = (status: "passed" | "failed", note = "") => {
      signal?.removeEventListener("abort", stop);
      const durationMs = performance.now() - startedAt;
      resolve({ name: step.name, status, durationMs, output: output + note });
    };
    child.on("error", (error) => finish("failed", String(error)));
    child.on("close", (code, killedBy) =>
      finish(code === 0 ? "passed" : "failed", killedBy ? `\nstopped by ${killedBy}` : ""),
    );
  });
}
