import * as os from "node:os";

import { ProjectError } from "./errors.ts";
import { orderByDuration, readPlan, writePlan } from "./plan.ts";
import { bundle, findTestFiles } from "./project/bundle.ts";
import { loadConfig } from "./project/config.ts";
import { loadEsbuild } from "./project/esbuild.ts";
import { cacheDirectory, type DeferredTest, readSettings } from "./project/settings.ts";
import { createLocator } from "./project/sourceLocations.ts";
import type { FileResult, TestStatus } from "./results.ts";
import { WorkerPool } from "./worker/pool.ts";

export interface RunOptions {
  readonly root: string;
  /** Runs only the files whose path has one of these texts. */
  readonly filter?: readonly string[];
  readonly workers?: number;
  readonly cache?: string;
  readonly fileTimeoutMs?: number;
}

export interface RunReport {
  readonly ok: boolean;
  readonly files: readonly FileResult[];
  readonly counts: Readonly<Record<TestStatus, number>>;
  /** Entries of workerdOnly whose test passes here now. */
  readonly staleDeferrals: readonly DeferredTest[];
  readonly buildMs: number;
  readonly totalMs: number;
}

/** Leaves two cores for the other steps, which run at the same time. */
const defaultWorkerCount = () => Math.max(1, os.availableParallelism() - 2);

/** Runs every test file of the project, on several processes, after one compile. */
export async function runTests({
  root,
  filter = [],
  workers = defaultWorkerCount(),
  cache = cacheDirectory(root),
  fileTimeoutMs = 120_000,
}: RunOptions): Promise<RunReport> {
  const startedAt = performance.now();
  const plan = readPlan(cache);
  // The processes start first, because they get ready while this one compiles.
  using pool = new WorkerPool(workers);
  const preparing = pool.prepare(root, plan.statementPaths);

  const esbuild = loadEsbuild(root);
  const config = await loadConfig(root, esbuild);
  const { workerdOnly } = readSettings(root);
  const files = findTestFiles(root, config.include).filter(
    (file) => filter.length === 0 || filter.some((text) => file.includes(text)),
  );
  if (files.length === 0) throw new ProjectError("no test files found");
  const { code } = await bundle(root, config, esbuild, files);
  const states = await preparing;
  const buildMs = performance.now() - startedAt;

  const ordered = orderByDuration(files, plan);
  const { results, usedPaths } = await pool.run(config, code, states, ordered, fileTimeoutMs);
  if (filter.length === 0) writePlan(cache, results, usedPaths);

  let reported = results.toSorted((a, b) => (a.file < b.file ? -1 : 1));
  if (reported.some(hasFailure)) {
    // The source map costs time, so it is made only when there is a failure to locate.
    const { sourceMap } = await bundle(root, config, esbuild, files, { sourceMap: true });
    if (sourceMap) reported = locateFailures(reported, createLocator(root, sourceMap));
  }
  const deferrals = workerdOnly.filter(({ file }) => files.includes(file));
  const { results: final, stale } = applyDeferrals(reported, deferrals);
  const counts = countStatuses(final);
  return {
    // A file without tests is a failure: a harness that collects nothing must never look green.
    ok: counts.failed === 0 && final.every(({ error, tests }) => !error && tests.length > 0),
    files: final,
    counts,
    staleDeferrals: stale,
    buildMs,
    totalMs: performance.now() - startedAt,
  };
}

const hasFailure = ({ error, tests }: FileResult) =>
  error !== null || tests.some(({ status }) => status === "failed");

const locateFailures = (results: readonly FileResult[], locate: (text: string) => string) =>
  results.map((result) => ({
    ...result,
    error: result.error && locate(result.error),
    tests: result.tests.map((test) => ({ ...test, detail: test.detail && locate(test.detail) })),
  }));

function applyDeferrals(results: readonly FileResult[], deferrals: readonly DeferredTest[]) {
  const stale: DeferredTest[] = [];
  const reasons = new Map<string, string>();
  const keyOf = (file: string, test: string) => JSON.stringify([file, test]);
  for (const deferral of deferrals) {
    const test = results
      .find(({ file }) => file === deferral.file)
      ?.tests.find(({ name }) => name === deferral.test);
    if (!test) {
      throw new ProjectError(`ffci.json: no such test: ${deferral.file} > ${deferral.test}`);
    }
    if (test.status === "failed") reasons.set(keyOf(deferral.file, deferral.test), deferral.reason);
    else stale.push(deferral);
  }
  const deferred = results.map((result) => ({
    ...result,
    tests: result.tests.map((test) => {
      const reason = reasons.get(keyOf(result.file, test.name));
      if (reason === undefined || test.status !== "failed") return test;
      return { ...test, status: "deferred" as const, detail: reason };
    }),
  }));
  return { results: deferred, stale };
}

function countStatuses(results: readonly FileResult[]): Record<TestStatus, number> {
  const counts = { passed: 0, failed: 0, skipped: 0, deferred: 0 };
  for (const { tests } of results) for (const { status } of tests) counts[status]++;
  return counts;
}
