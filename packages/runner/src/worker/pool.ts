import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { BlockCoverage } from "#coverage/blockCounts";
import type { ProjectConfig } from "#project/config";
import type { TestFile } from "#project/testFiles";
import type { Trace } from "#selection/records";
import { failedFile, type FileResult } from "#shared/results";
import type { UsedPath } from "#workers-runtime/d1/history";
import type { PreparedState } from "#workers-runtime/d1/preparedState";

import type { ExchangeKind, Exchanges, Reply, StatementPath } from "./protocol.ts";

const WORKER = NodePath.join(import.meta.dirname, "main.ts");

class WorkerProcess implements Disposable {
  readonly #child: NodeChildProcess.ChildProcess = NodeChildProcess.fork(WORKER, [], {
    execArgv: ["--no-warnings"],
    env: { PATH: process.env["PATH"], TZ: "UTC", NODE_ENV: "test" },
    serialization: "advanced",
  });

  /** Sends one request and waits for its reply. Rejects when the process stops or takes too long. */
  ask<Kind extends ExchangeKind>(
    kind: Kind,
    payload: Exchanges[Kind]["request"],
    timeoutMs?: number,
  ): Promise<Exchanges[Kind]["reply"]> {
    const child = this.#child;
    const { promise, resolve, reject } = Promise.withResolvers<Exchanges[Kind]["reply"]>();
    const onMessage = (message: unknown) => resolve((message as Reply<Kind>).reply);
    const onExit = () => reject(new Error("the worker stopped during this file"));
    const onTimeout = () => {
      reject(new Error(`no result after ${Number(timeoutMs) / 1000}s: an endless loop?`));
      child.kill("SIGKILL");
    };
    if (child.exitCode !== null || child.signalCode !== null) onExit();
    child.once("message", onMessage);
    child.once("exit", onExit);
    const timer = timeoutMs === undefined ? undefined : setTimeout(onTimeout, timeoutMs);
    // A failed send means that the process is gone, and then "exit" follows.
    child.send({ kind, payload }, () => {});
    return promise.finally(() => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
    });
  }

  [Symbol.dispose](): void {
    this.#child.kill("SIGKILL");
  }
}

export interface PoolRun {
  readonly results: FileResult[];
  readonly usedPaths: UsedPath[];
  /** By test file. Empty when nothing was followed. */
  readonly traces: Map<string, Trace>;
  /** From each process. Empty when nothing was counted. */
  readonly counts: BlockCoverage[];
}

/**
 * Processes that take test files from one queue. They are not threads, because all threads of a
 * process share one SQLite allocator lock, and eight threads were slower than one.
 */
export class WorkerPool implements Disposable {
  readonly #workers: readonly WorkerProcess[];
  readonly #directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ffci-"));
  readonly #dispose = () => this[Symbol.dispose]();

  constructor(size: number) {
    // Also runs after a crash or a cancelled job.
    process.once("exit", this.#dispose);
    this.#workers = Array.from({ length: size }, () => new WorkerProcess());
  }

  /** Never rejects: a state that is not prepared is made again by the files that need it. */
  async prepare(root: string, statementPaths: readonly (readonly string[])[]) {
    if (this.#workers.length === 0) return [];
    const jobs = divide(
      statementPaths.map((statements, id) => ({ id, statements })),
      this.#workers.length,
    );
    const prepared = this.#workers.map((worker, index) =>
      worker
        .ask("prepare", { root, directory: this.#directory, paths: jobs[index] ?? [] })
        .catch((): readonly PreparedState[] => []),
    );
    return (await Promise.all(prepared)).flat();
  }

  /** Never rejects: a worker that cannot load the environment reports it with its first file. */
  async warm(root: string, files: readonly TestFile[]): Promise<void> {
    const environments = [...new Set(files.map(({ environment }) => environment))];
    const warming = this.#workers.map((worker) => worker.ask("warm", { root, environments }));
    await Promise.allSettled(warming);
  }

  async run(
    root: string,
    config: ProjectConfig,
    code: string,
    states: readonly PreparedState[],
    files: readonly TestFile[],
    fileTimeoutMs: number,
    { trace, coverage }: { readonly trace: boolean; readonly coverage: boolean },
  ): Promise<PoolRun> {
    if (files.length === 0) return { results: [], usedPaths: [], traces: new Map(), counts: [] };
    const script = NodePath.join(this.#directory, "bundle.js");
    NodeFS.writeFileSync(script, code);
    const queue = [...files];
    const run: PoolRun = { results: [], usedPaths: [], traces: new Map(), counts: [] };

    const drainQueue = async (worker: WorkerProcess) => {
      const directory = this.#directory;
      await worker.ask("load", { root, directory, script, config, states, trace, coverage });
      for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
        try {
          const { result, trace } = await worker.ask("run", file, fileTimeoutMs);
          run.results.push(result);
          if (trace) run.traces.set(file.name, trace);
        } catch (error) {
          run.results.push(failedFile(file.name, error instanceof Error ? error.message : ""));
          return;
        }
      }
      const { usedPaths, counts } = await worker.ask("finish", null);
      run.usedPaths.push(...usedPaths);
      if (counts) run.counts.push(counts);
    };
    // A worker that stops leaves its files in the queue for the others.
    await Promise.allSettled(this.#workers.map(drainQueue));
    for (const file of queue) run.results.push(failedFile(file.name, "this file did not run"));
    return run;
  }

  [Symbol.dispose](): void {
    process.off("exit", this.#dispose);
    for (const worker of this.#workers) worker[Symbol.dispose]();
    NodeFS.rmSync(this.#directory, { recursive: true, force: true });
  }
}

/** Gives each path to the part that has the fewest statements so far. */
function divide(paths: readonly StatementPath[], count: number): StatementPath[][] {
  const parts = Array.from({ length: count }, () => ({ paths: [] as StatementPath[], size: 0 }));
  for (const item of paths) {
    const smallest = parts.reduce((a, b) => (b.size < a.size ? b : a));
    smallest.paths.push(item);
    smallest.size += item.statements.length;
  }
  return parts.map((part) => part.paths);
}
