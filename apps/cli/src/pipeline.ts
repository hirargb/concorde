import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import {
  cacheDirectory,
  readSettings,
  settingsFile,
  type SetupStep,
  type Step,
} from "#project/settings";
import { listFiles } from "#reporting/git";
import { ProjectError } from "#shared/errors";

const TEST_COMMAND = NodePath.join(import.meta.dirname, "ffci-test.ts");
/** Prints the CPU time of a command after it, on a channel of its own, and keeps its exit code. */
const CPU_CHANNEL = 3;
const WITH_CPU_TIME = `trap 'times >&${CPU_CHANNEL}' EXIT\n`;
const MINUTES_AND_SECONDS = /(\d+)m([\d.]+)s/g;
/** The last passes of a step, so that a change of the branch does not lose them all. */
const PASSES_PER_STEP = 20;

export interface StepResult {
  readonly name: string;
  readonly status: "passed" | "failed" | "unchanged";
  readonly durationMs: number;
  readonly output: string;
  /** The processor time of the step and all that it started. Null when it is not known. */
  readonly cpuMs: number | null;
}

export interface PipelineReport {
  readonly ok: boolean;
  readonly steps: readonly StepResult[];
  readonly durationMs: number;
}

export interface PipelineOptions {
  readonly signal?: AbortSignal;
  /** More arguments for the step that runs the tests. */
  readonly testArguments?: readonly string[];
  /** Runs also the steps that passed before on the same files. */
  readonly all?: boolean;
}

/** Runs the setup steps in order, and then all other steps of ffci.json at the same time. */
export async function runPipeline(
  root: string,
  options: PipelineOptions = {},
): Promise<PipelineReport> {
  const startedAt = performance.now();
  const { before, steps } = readSettings(root);
  if (steps.length === 0) throw new ProjectError(`no steps in ${settingsFile(root)}`);
  NodeFS.mkdirSync(cacheDirectory(root), { recursive: true });

  const results: StepResult[] = [];
  const report = () => ({
    ok: results.every(({ status }) => status !== "failed"),
    steps: results,
    durationMs: performance.now() - startedAt,
  });
  for (const step of before) {
    results.push(await runWhenChanged(root, step, stampOf(root, step, step.when), options, 1));
    if (!report().ok) return report();
  }
  const files = steps.some(({ paths }) => paths) ? await listFiles(root) : null;
  const running = steps.map((step) => {
    // Without git, it is not known which files belong to the project.
    if (options.all || !step.paths || !files) return runStep(root, step, options);
    const stamp = stampOf(root, step, selectFiles(files, step));
    return runWhenChanged(root, step, stamp, options, PASSES_PER_STEP);
  });
  results.push(...(await Promise.all(running)));
  return report();
}

/** A pattern that matches nothing is probably a mistake, and it would skip the step for ever. */
function selectFiles(files: readonly string[], { name, paths = [] }: Step): string[] {
  const selected = new Set<string>();
  for (const pattern of paths) {
    const matching = files.filter((file) => NodePath.matchesGlob(file, pattern));
    if (matching.length === 0) throw new ProjectError(`step "${name}": no file for ${pattern}`);
    for (const file of matching) selected.add(file);
  }
  return [...selected].sort();
}

async function runWhenChanged(
  root: string,
  step: SetupStep | Step,
  stamp: string,
  options: PipelineOptions,
  passesToKeep: number,
): Promise<StepResult> {
  const stampFile = NodePath.join(cacheDirectory(root), `${step.name.replaceAll("/", "-")}.stamp`);
  const passes = readIfPresent(stampFile)?.toString().split("\n") ?? [];
  if (passes.includes(stamp)) {
    return { name: step.name, status: "unchanged", durationMs: 0, output: "", cpuMs: 0 };
  }
  const result = await runStep(root, step, options);
  if (result.status === "passed") {
    // The step may have replaced node_modules, and the cache is inside it.
    NodeFS.mkdirSync(cacheDirectory(root), { recursive: true });
    NodeFS.writeFileSync(stampFile, [stamp, ...passes].slice(0, passesToKeep).join("\n"));
  }
  return result;
}

function stampOf(root: string, step: SetupStep | Step, files: readonly string[]): string {
  const command = "run" in step ? step.run : "tests";
  const hash = NodeCrypto.createHash("sha256").update(JSON.stringify([command, process.version]));
  for (const name of files) {
    hash.update(`\0${name}\0`).update(readIfPresent(NodePath.join(root, name)) ?? "absent");
  }
  return hash.digest("hex");
}

/** Reads without a check before it, because another step can remove the file between the two. */
function readIfPresent(file: string): Buffer | null {
  try {
    return NodeFS.readFileSync(file);
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes(Object(error).code)) return null;
    throw error;
  }
}

function runStep(
  root: string,
  step: SetupStep | Step,
  { signal, testArguments = [] }: PipelineOptions,
): Promise<StepResult> {
  const startedAt = performance.now();
  const testCommand = [process.execPath, "--no-warnings", TEST_COMMAND, "--root", root];
  const args =
    "run" in step
      ? [`${WITH_CPU_TIME}${step.run}`]
      : [`${WITH_CPU_TIME}"$@"`, "sh", ...testCommand, ...testArguments];
  // The step leads its own process group, so a cancelled job also stops what the step started.
  const child = NodeChildProcess.spawn("/bin/sh", ["-c", ...args], {
    cwd: root,
    detached: true,
    stdio: ["ignore", "pipe", "pipe", "pipe"],
    env: { ...process.env, CI: "1", FFCI_CACHE: cacheDirectory(root) },
  });
  const stop = () => {
    if (child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
  };
  signal?.addEventListener("abort", stop);

  let output = "";
  let times = "";
  const collect = (text: string) => {
    output += text;
  };
  const listen = (channel: number, onText: (text: string) => void) =>
    (child.stdio[channel] as NodeStream.Readable).setEncoding("utf8").on("data", onText);
  listen(1, collect);
  listen(2, collect);
  listen(CPU_CHANNEL, (text) => {
    times += text;
  });
  return new Promise((resolve) => {
    const finish = (status: "passed" | "failed", note = "") => {
      signal?.removeEventListener("abort", stop);
      const durationMs = performance.now() - startedAt;
      const cpuMs = readCpuTime(times);
      resolve({ name: step.name, status, durationMs, output: output + note, cpuMs });
    };
    child.on("error", (error) => finish("failed", String(error)));
    child.on("close", (code, killedBy) =>
      finish(code === 0 ? "passed" : "failed", killedBy ? `\nstopped by ${killedBy}` : ""),
    );
  });
}

/** Adds what `times` prints: the user and the system time of the shell, and of its children. */
function readCpuTime(times: string): number | null {
  const values = [...times.matchAll(MINUTES_AND_SECONDS)];
  if (values.length === 0) return null;
  return values.reduce((sum, [, minutes, rest]) => {
    return sum + (Number(minutes) * 60 + Number(rest)) * 1_000;
  }, 0);
}
