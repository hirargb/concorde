import * as os from "node:os";

import { runWithVitest } from "./confirm.ts";
import { describeError, ProjectError } from "./errors.ts";
import { NO_PLAN, orderByDuration, readPlan, writePlan } from "./plan.ts";
import { bundle } from "./project/bundle.ts";
import { loadConfig } from "./project/config.ts";
import { loadEsbuild } from "./project/esbuild.ts";
import { cacheDirectory, type DeferredTest, readSettings } from "./project/settings.ts";
import { createLocator } from "./project/sourceLocations.ts";
import { findTestFiles, type TestFile } from "./project/testFiles.ts";
import { failedFile, type FileResult, type TestResult, type TestStatus } from "./results.ts";
import { Selection } from "./selection/selection.ts";
import { WorkerPool } from "./worker/pool.ts";

export interface RunOptions {
  readonly root: string;
  /** The vitest config, relative to the root. Without it, the usual names are tried. */
  readonly configFile?: string;
  /** Runs only the files whose path has one of these texts. */
  readonly filter?: readonly string[];
  readonly workers?: number;
  readonly cache?: string;
  /** Runs the files that failed again with vitest, and uses that result. On by default. */
  readonly confirm?: boolean;
  readonly fileTimeoutMs?: number;
  /** Leaves out the files that passed before and that no change since then affects. */
  readonly changed?: boolean;
  /** How often a failed test runs again, instead of the number in the vitest config. */
  readonly retry?: number;
}

export interface RunReport {
  readonly ok: boolean;
  readonly files: readonly FileResult[];
  readonly counts: Readonly<Record<TestStatus, number>>;
  /** Entries of workerdOnly whose test passes here now. */
  readonly staleDeferrals: readonly DeferredTest[];
  /** With `changed`: why every file ran, when the changes could not be read. */
  readonly selectionProblem: string | null;
  /** With `changed`: why each file ran. */
  readonly reasons: ReadonlyMap<string, string>;
  readonly buildMs: number;
  readonly totalMs: number;
}

/** Each process loads the test libraries and the environment, so few files need few processes. */
const FILES_PER_WORKER = 7;

/** Leaves two cores for the other steps, which run at the same time. */
const workerCount = (fileCount: number) =>
  Math.max(1, Math.min(os.availableParallelism() - 2, Math.ceil(fileCount / FILES_PER_WORKER)));

/** Runs every test file of the project, on several processes, after one compile. */
export async function runTests({
  root,
  configFile,
  filter = [],
  workers,
  cache = cacheDirectory(root),
  confirm = true,
  fileTimeoutMs = 120_000,
  changed = false,
  retry,
}: RunOptions): Promise<RunReport> {
  const startedAt = performance.now();
  const plan = readPlan(cache);
  const esbuild = loadEsbuild(root);
  const loaded = await loadConfig(root, esbuild, configFile);
  const config = retry === undefined ? loaded : { ...loaded, retry };
  const { workerdOnly } = readSettings(root);
  const files = findTestFiles(root, config).filter(
    ({ name }) => filter.length === 0 || filter.some((text) => name.includes(text)),
  );
  if (files.length === 0) throw new ProjectError("no test files found");
  const isForVitest = ({ name, needsVitest, hash }: TestFile) =>
    confirm && (needsVitest || plan.vitestFiles[name] === hash);
  const own = files.filter((file) => !isForVitest(file));
  const vitestNames = files.filter(isForVitest).map(({ name }) => name);
  // Vitest works on these files while this tool compiles and runs the others.
  const delegated = runWithVitest(root, configFile, vitestNames);
  const compiling = bundle(root, config, esbuild, own);
  const { selection, selectionProblem } = changed
    ? await select(root, cache, config, await compiling, own)
    : NO_SELECTION;
  const reused = selection?.reused ?? [];
  const reusedNames = new Set(reused.map(fileOf));
  const chosen = own.filter(({ name }) => !reusedNames.has(name));
  // Without a selection, the processes get ready while this one compiles.
  using pool = new WorkerPool(chosen.length === 0 ? 0 : (workers ?? workerCount(chosen.length)));
  const preparing = pool.prepare(root, plan.statementPaths);
  const warming = preparing.then(() => pool.warm(root, chosen));
  const { code } = await compiling;
  const states = await preparing;
  await warming;
  const buildMs = performance.now() - startedAt;

  const { results, usedPaths, traces } = await pool.run(
    root,
    config,
    code,
    states,
    orderByDuration(chosen, plan),
    fileTimeoutMs,
    selection !== null,
  );
  const deferrals = workerdOnly.filter(({ file }) => files.some(({ name }) => name === file));
  const isDeferred = (file: string, test: TestResult) =>
    deferrals.some((deferral) => deferral.file === file && deferral.test === test.name);
  // The deferrals are applied to a reused result again.
  const isExpected = (result: FileResult) =>
    result.error === null &&
    result.tests.length > 0 &&
    result.tests.every((test) => test.status !== "failed" || isDeferred(result.file, test));
  selection?.save(results.filter(isExpected), traces, files);

  let reported: readonly FileResult[] = results;
  if (!reported.every(isExpected)) {
    // The source map costs time, so it is made only when there is a failure to locate.
    const { sourceMap } = await bundle(root, config, esbuild, own, { sourceMap: true });
    if (sourceMap) reported = locateFailures(reported, createLocator(root, sourceMap));
  }
  const complete = [
    ...reported,
    ...reused,
    ...completeResults(vitestNames, await delegated),
  ].toSorted(byFile);
  const { results: deferred, stale } = applyDeferrals(complete, deferrals);
  const final = confirm ? await confirmFailures(root, configFile, deferred) : deferred;
  if (filter.length === 0) {
    // A file that failed here and passed in vitest starts in vitest next time, beside the others.
    const passedInVitest = new Set(
      final.filter((result) => result.runner === "vitest" && !hasFailure(result)).map(fileOf),
    );
    const vitestFiles = files.filter(({ name }) => passedInVitest.has(name));
    const hashes = Object.fromEntries(vitestFiles.map(({ name, hash }) => [name, hash]));
    writePlan(cache, changed ? plan : NO_PLAN, results, usedPaths, hashes);
  }
  const counts = countStatuses(final);
  return {
    ok: !final.some(hasFailure),
    files: final,
    counts,
    staleDeferrals: stale,
    selectionProblem,
    reasons: selection?.reasons ?? new Map(),
    buildMs,
    totalMs: performance.now() - startedAt,
  };
}

const NO_SELECTION = { selection: null, selectionProblem: null };

/** A selection that is not possible only costs time: every file runs. */
async function select(
  ...args: Parameters<typeof Selection.create>
): Promise<{ selection: Selection | null; selectionProblem: string | null }> {
  try {
    return { selection: await Selection.create(...args), selectionProblem: null };
  } catch (error) {
    return { selection: null, selectionProblem: describeError(error) };
  }
}

/** A file without tests is a failure: a harness that collects nothing must never look green. */
const hasFailure = ({ error, tests }: FileResult) =>
  error !== null || tests.length === 0 || tests.some(({ status }) => status === "failed");

/** This tool is a copy of the real runtime, so a failure counts only when the original agrees. */
async function confirmFailures(
  root: string,
  configFile: string | undefined,
  results: readonly FileResult[],
): Promise<readonly FileResult[]> {
  const isUnconfirmed = (result: FileResult) => result.runner === "ffci" && hasFailure(result);
  const failed = results.filter(isUnconfirmed).map(({ file }) => file);
  const confirmed = await runWithVitest(root, configFile, failed);
  const verdicts = new Map(confirmed.map((result) => [result.file, result]));
  return results.map((result) =>
    isUnconfirmed(result) ? (verdicts.get(result.file) ?? result) : result,
  );
}

const fileOf = ({ file }: FileResult) => file;
const byFile = (a: FileResult, b: FileResult) => (a.file < b.file ? -1 : 1);

/** A file that vitest did not report must not disappear from the result. */
const completeResults = (files: readonly string[], results: readonly FileResult[]) =>
  files.map(
    (file) =>
      results.find((result) => result.file === file) ?? {
        ...failedFile(file, "vitest gave no result for this file"),
        runner: "vitest" as const,
      },
  );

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
