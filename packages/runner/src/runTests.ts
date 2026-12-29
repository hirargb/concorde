import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { CoverageCollector } from "#coverage/collector";
import { findMissedLimits, writeReports } from "#coverage/report";
import { bundle } from "#project/bundle";
import { type Esbuild, loadEsbuild } from "#project/esbuild";
import { type Project, loadProjects } from "#project/projects";
import { cacheDirectory, type DeferredTest, readSettings } from "#project/settings";
import { selectShard, type Shard } from "#project/shard";
import { createLocator } from "#project/sourceLocations";
import { findTestFiles, type TestFile } from "#project/testFiles";
import { Selection } from "#selection/selection";
import { describeError, ProjectError } from "#shared/errors";
import {
  failedFile,
  type FileResult,
  labelOf,
  type TestResult,
  type TestStatus,
} from "#shared/results";

import { runWithVitest, type VitestCommand } from "./confirm.ts";
import { NO_PLAN, orderByDuration, readPlan, writePlan } from "./plan.ts";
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
  /** Runs only one part of the files. */
  readonly shard?: Shard;
  /** Makes the coverage reports of the vitest config and checks its limits. */
  readonly coverage?: boolean;
}

export interface RunReport {
  readonly ok: boolean;
  readonly shard: Shard | null;
  /** The files of all shards. A merge proves with this that each file ran. */
  readonly allFiles: readonly string[];
  readonly files: readonly FileResult[];
  readonly counts: Readonly<Record<TestStatus, number>>;
  /** Entries of workerdOnly whose test passes here now. */
  readonly staleDeferrals: readonly DeferredTest[];
  /** The projects that only vitest can run, each with the reason. */
  readonly vitestProjects: readonly string[];
  /** With `changed`: why every file ran, when the changes could not be read. */
  readonly selectionProblem: string | null;
  /** With `changed`: why each file ran. */
  readonly reasons: ReadonlyMap<string, string>;
  /** The limits of the coverage that the run did not reach. */
  readonly missedLimits: readonly string[];
  readonly buildMs: number;
  readonly totalMs: number;
}

/** Each process loads the test libraries and the environment, so few files need few processes. */
const FILES_PER_WORKER = 7;

/** Leaves two cores for the other steps, which run at the same time. */
const workerCount = (fileCount: number) =>
  Math.max(1, Math.min(NodeOS.availableParallelism() - 2, Math.ceil(fileCount / FILES_PER_WORKER)));

/** Runs every test file of every project in the vitest config. */
export async function runTests(options: RunOptions): Promise<RunReport> {
  const startedAt = performance.now();
  const { root, configFile, cache = cacheDirectory(root), shard } = options;
  const esbuild = loadEsbuild(root);
  const { projects, coverage: coverageConfig } = await loadProjects(root, esbuild, configFile);
  if (options.coverage && (options.changed || shard || options.filter?.length)) {
    throw new ProjectError("--coverage needs a run of all files on one machine");
  }
  const configs = projects.map(({ config }) => config);
  const collector = options.coverage
    ? await CoverageCollector.create(root, esbuild, coverageConfig, configs)
    : null;
  const running: Promise<RunReport>[] = [];
  for (const [index, project] of projects.entries()) {
    const label = ({ file }: { readonly file: string }) => ({
      file: NodePath.relative(root, NodePath.join(project.root, file)),
      ...(project.name !== null && { project: project.name }),
    });
    const projectOptions = {
      ...options,
      cache: project.name === null ? cache : NodePath.join(cache, `project-${index}`),
      // Else the first part would get the only file of every small project.
      ...(shard && { shard: { ...shard, index: ((shard.index - 1 + index) % shard.count) + 1 } }),
    };
    const ownWork = Promise.withResolvers<void>();
    const start = (chosen: Project) =>
      runProject(chosen, esbuild, projectOptions, collector, ownWork.resolve).then((report) => ({
        ...report,
        files: report.files.map((result) => ({ ...result, ...label(result) })),
        allFiles: report.allFiles.map((file) => labelOf(label({ file }))),
        reasons: new Map(
          [...report.reasons].map(([file, reason]) => [labelOf(label({ file })), reason]),
        ),
      }));
    const report = start(project).catch((error: unknown) => {
      const canUseVitest = error instanceof ProjectError && options.confirm !== false;
      // With only one project there is nothing left to save, so the person must see the error.
      if (!canUseVitest || project.name === null || project.problem !== null) throw error;
      const problem = error.message;
      return start({ ...project, problem });
    });
    running.push(report);
    // The work here goes one project after another, because each one uses all cores. The checks in
    // vitest are few, so they go on beside the next project.
    await Promise.race([ownWork.promise, report.catch(() => {})]);
  }
  const reports = await Promise.all(running);
  const allFiles = reports.flatMap((report) => report.allFiles);
  if (allFiles.length === 0) throw new ProjectError("no test files found");
  const merged = mergeReports(reports);
  if (!shard && !options.filter?.length) {
    const ran = new Set(merged.files.map(fileOf));
    const unknown = readSettings(root).workerdOnly.find(({ file }) => !ran.has(file));
    if (unknown) throw new ProjectError(`ffci.json: no such test file: ${unknown.file}`);
  }
  let missedLimits: readonly string[] = [];
  if (collector && (merged.ok || collector.options.reportOnFailure)) {
    await collector.addUntested();
    await writeReports(root, collector);
    missedLimits = findMissedLimits(root, collector);
  }
  return {
    ...merged,
    ok: merged.ok && missedLimits.length === 0,
    missedLimits,
    shard: shard ?? null,
    allFiles,
    totalMs: performance.now() - startedAt,
  };
}

/** Runs the test files of one project on several processes, after one compile. */
async function runProject(
  { name: projectName, root, config: loaded, problem }: Project,
  esbuild: Esbuild,
  options: RunOptions & { readonly cache: string },
  collector: CoverageCollector | null,
  /** Called when only checks in vitest are left. */
  onOwnWorkDone: () => void,
): Promise<RunReport> {
  const { filter = [], workers, cache, confirm = true, fileTimeoutMs = 120_000 } = options;
  const { changed = false, retry, shard, configFile } = options;
  const startedAt = performance.now();
  const plan = readPlan(cache);
  const config = retry === undefined ? loaded : { ...loaded, retry };
  const { workerdOnly } = readSettings(options.root);
  const toLabel = (name: string) => NodePath.relative(options.root, NodePath.join(root, name));
  const all = findTestFiles(root, config).filter(
    ({ name }) => filter.length === 0 || filter.some((text) => toLabel(name).includes(text)),
  );
  const files = shard ? selectShard(all, shard) : all;
  const allFiles = all.map(({ name }) => name);
  if (files.length === 0) return { ...EMPTY_REPORT, allFiles };
  const vitest: VitestCommand = {
    root: options.root,
    project: projectName,
    projectRoot: root,
    coverage: collector?.map,
    ...(configFile !== undefined && { configFile }),
  };
  if (problem !== null && !confirm) throw new ProjectError(`${projectName}: ${problem}`);
  const isForVitest = ({ name, needsVitest, hash }: TestFile) =>
    confirm && (problem !== null || needsVitest || plan.vitestFiles[name] === hash);
  const own = files.filter((file) => !isForVitest(file));
  const vitestNames = files.filter(isForVitest).map(({ name }) => name);
  // Vitest works on these files while this tool compiles and runs the others.
  const delegated = runWithVitest(vitest, vitestNames);
  const bundleOptions = collector ? { sourceMap: true, keepUnusedCode: true } : {};
  const compiling = bundle(root, config, esbuild, own, bundleOptions);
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

  const {
    results,
    usedPaths,
    traces,
    counts: blockCounts,
  } = await pool.run(root, config, code, states, orderByDuration(chosen, plan), fileTimeoutMs, {
    trace: selection !== null,
    coverage: collector !== null,
  });
  pool[Symbol.dispose]();
  await collector?.addBundle(root, await compiling, blockCounts);
  onOwnWorkDone();
  // The settings name a file from the root of the run, and a project from its own root.
  const deferrals = workerdOnly.flatMap((deferral) => {
    const found = files.find(({ name }) => toLabel(name) === deferral.file);
    return found ? [{ ...deferral, file: found.name }] : [];
  });
  const isDeferred = (file: string, test: TestResult) =>
    deferrals.some((deferral) => deferral.file === file && deferral.test === test.name);
  // The deferrals are applied to a reused result again.
  const isExpected = (result: FileResult) =>
    result.error === null &&
    result.tests.length > 0 &&
    result.tests.every((test) => test.status !== "failed" || isDeferred(result.file, test));
  selection?.save(results.filter(isExpected), traces, all);

  let reported: readonly FileResult[] = results;
  if (!reported.every(isExpected)) {
    // The source map costs time, so it is made only when there is a failure to locate.
    const { sourceMap } = await bundle(root, config, esbuild, own, {
      ...bundleOptions,
      sourceMap: true,
    });
    if (sourceMap) reported = locateFailures(reported, createLocator(root, sourceMap));
  }
  const complete = [
    ...reported,
    ...reused,
    ...completeResults(vitestNames, await delegated),
  ].toSorted(byFile);
  const { results: deferred, stale } = applyDeferrals(complete, deferrals);
  const final = confirm ? await confirmFailures(vitest, deferred) : deferred;
  if (filter.length === 0) {
    // A file that failed here and passed in vitest starts in vitest next time, beside the others.
    const passedInVitest = new Set(
      final.filter((result) => result.runner === "vitest" && !hasFailure(result)).map(fileOf),
    );
    const vitestFiles = files.filter(({ name }) => passedInVitest.has(name));
    const inShard = new Set(files.map(({ name }) => name));
    const others = Object.entries(plan.vitestFiles).filter(([name]) => !inShard.has(name));
    const hashes = Object.fromEntries([
      ...(shard ? others : []),
      ...vitestFiles.map(({ name, hash }) => [name, hash] as const),
    ]);
    writePlan(cache, changed || shard ? plan : NO_PLAN, results, usedPaths, hashes);
  }
  const counts = countStatuses(final);
  return {
    ok: !final.some(hasFailure),
    shard: null,
    allFiles,
    files: final,
    counts,
    staleDeferrals: stale.map((deferral) => ({ ...deferral, file: toLabel(deferral.file) })),
    vitestProjects: problem === null ? [] : [`${projectName}: ${problem}`],
    selectionProblem,
    reasons: selection?.reasons ?? new Map(),
    missedLimits: [],
    buildMs,
    totalMs: performance.now() - startedAt,
  };
}

const EMPTY_REPORT: RunReport = {
  ok: true,
  shard: null,
  allFiles: [],
  files: [],
  counts: { passed: 0, failed: 0, skipped: 0, deferred: 0 },
  staleDeferrals: [],
  vitestProjects: [],
  selectionProblem: null,
  reasons: new Map(),
  missedLimits: [],
  buildMs: 0,
  totalMs: 0,
};

/** Joins the reports of several projects or several machines. */
export function mergeReports(reports: readonly RunReport[]): RunReport {
  const files = reports.flatMap((report) => report.files);
  return {
    ok: reports.every(({ ok }) => ok),
    shard: null,
    allFiles: reports.flatMap((report) => report.allFiles),
    files,
    counts: countStatuses(files),
    staleDeferrals: reports.flatMap((report) => report.staleDeferrals),
    vitestProjects: [...new Set(reports.flatMap((report) => report.vitestProjects))],
    selectionProblem:
      reports.map((report) => report.selectionProblem).find((problem) => problem !== null) ?? null,
    reasons: new Map(reports.flatMap((report) => [...report.reasons])),
    missedLimits: reports.flatMap((report) => report.missedLimits),
    buildMs: reports.reduce((sum, { buildMs }) => sum + buildMs, 0),
    totalMs: Math.max(0, ...reports.map(({ totalMs }) => totalMs)),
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
    const problem = error instanceof ProjectError ? error.message : describeError(error);
    return { selection: null, selectionProblem: problem };
  }
}

/** A file without tests is a failure: a harness that collects nothing must never look green. */
const hasFailure = ({ error, tests }: FileResult) =>
  error !== null || tests.length === 0 || tests.some(({ status }) => status === "failed");

/** This tool is a copy of the real runtime, so a failure counts only when the original agrees. */
async function confirmFailures(
  vitest: VitestCommand,
  results: readonly FileResult[],
): Promise<readonly FileResult[]> {
  const isUnconfirmed = (result: FileResult) => result.runner === "ffci" && hasFailure(result);
  const failed = results.filter(isUnconfirmed).map(({ file }) => file);
  const confirmed = await runWithVitest(vitest, failed);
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
