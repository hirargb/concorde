import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import * as vm from "node:vm";

import { BlockCounts, type BlockCoverage } from "../coverage/blockCounts.ts";
import type { History } from "../d1/history.ts";
import { describeError } from "../errors.ts";
import { NodePlatform } from "../platforms/nodePlatform.ts";
import type { FileScope, Platform } from "../platforms/platform.ts";
import { WorkersPlatform } from "../platforms/workersPlatform.ts";
import {
  BUNDLE_NAME,
  BUNDLE_PARAMETERS,
  MISSING_PREFIX,
  MODULE_NAMES,
  RAW_PREFIX,
} from "../project/bundle.ts";
import type { ProjectConfig } from "../project/config.ts";
import type { TestFile } from "../project/testFiles.ts";
import type { FileResult, TestResult } from "../results.ts";
import { FunctionCoverage } from "../selection/coverage.ts";
import { InputTracker } from "../selection/inputs.ts";
import type { Trace } from "../selection/records.ts";
import { realTime } from "../virtualClock.ts";
import { createTestFileRun, type TestFileRun } from "../vitest/index.ts";
import type { TestLibraries } from "../vitest/libraries.ts";
import { snapshotFile, Snapshots } from "../vitest/snapshots.ts";
import { ConsoleCapture } from "./consoleCapture.ts";

type LoadModule = () => Promise<unknown>;

/** What the bundle's own code sets when it runs. */
interface BundleExports {
  main: LoadModule | null;
  setupFiles: readonly LoadModule[];
  files: Readonly<Record<string, LoadModule>>;
  /** The modules that test files import again after vi.resetModules(), by key. */
  reloads: Readonly<Record<string, LoadModule>>;
  readonly reload: (key: string) => Promise<unknown>;
}

type BundleFunction = (require: (id: string) => unknown, exports: BundleExports) => Promise<void>;

/** The names that vitest makes global when the config has `globals: true`. */
const GLOBAL_NAMES = [
  "suite",
  "test",
  "describe",
  "it",
  "chai",
  "expect",
  "assert",
  "expectTypeOf",
  "assertType",
  "vitest",
  "vi",
  "beforeAll",
  "afterAll",
  "beforeEach",
  "afterEach",
  "onTestFinished",
  "onTestFailed",
];

/** Runs one test file after another in this process, each with new modules, storage and globals. */
export class TestFileRunner {
  readonly #root: string;
  readonly #config: ProjectConfig;
  readonly #libraries: TestLibraries;
  readonly #snapshots: Snapshots;
  readonly #platform: Platform;
  readonly #evaluateBundle: BundleFunction;
  readonly #require: NodeJS.Require;
  readonly #rawTexts = new Map<string, string>();
  readonly #unhandled: unknown[] = [];
  readonly #coverage: FunctionCoverage | null;
  readonly #inputs: InputTracker | null;
  readonly #counts: BlockCounts | null;

  constructor(
    root: string,
    config: ProjectConfig,
    libraries: TestLibraries,
    history: History,
    code: string,
    { trace, coverage }: { readonly trace: boolean; readonly coverage: boolean },
  ) {
    this.#root = root;
    this.#config = config;
    this.#libraries = libraries;
    this.#snapshots = new Snapshots(libraries);
    this.#require = createRequire(path.join(root, "package.json"));
    const start = `"use strict"; var ${MODULE_NAMES.join(", ")};`;
    const header = `(async function (${BUNDLE_PARAMETERS.join(", ")}) {${start}`;
    this.#coverage = trace ? new FunctionCoverage(BUNDLE_NAME, header.length) : null;
    this.#inputs = trace ? new InputTracker() : null;
    this.#counts = coverage ? new BlockCounts(BUNDLE_NAME, header.length) : null;
    const wrapped = `${header}${code}\n})`;
    this.#evaluateBundle = new vm.Script(wrapped, { filename: BUNDLE_NAME }).runInThisContext();
    process.on("unhandledRejection", (error) => this.#unhandled.push(error));
    process.on("uncaughtException", (error) => this.#unhandled.push(error));
    this.#platform = config.worker
      ? new WorkersPlatform(config.worker, history)
      : new NodePlatform(root, config);
  }

  async run({ name, environment }: TestFile): Promise<FileResult> {
    const startedAt = realTime.now();
    const createExports = (): BundleExports => ({
      main: null,
      setupFiles: [],
      files: {},
      reloads: {},
      reload,
    });
    const evaluate = async (target: BundleExports) => {
      await this.#evaluateBundle(this.#createRequire(scope, testRun), target);
      return target;
    };
    let latest: Promise<BundleExports> | null = null;
    const reload = async (key: string) => {
      latest ??= evaluate(createExports());
      const load = (await latest).reloads[key];
      if (!load) throw new Error(`the bundle does not have ${key}`);
      return load();
    };
    const bundle = createExports();
    const loadMain = async () => {
      if (!bundle.main) throw new Error("this project has no main file");
      return bundle.main();
    };
    const scope = await this.#platform.open(environment, loadMain, this.#inputs);
    const output = new ConsoleCapture();
    const testRun = createTestFileRun(
      this.#libraries,
      this.#config,
      scope.isolation,
      this.#snapshots,
      () => {
        latest = null;
      },
    );
    await this.#snapshots.open(path.join(this.#root, name));
    this.#inputs?.addFile(snapshotFile(path.join(this.#root, name)));

    let tests: readonly TestResult[] = [];
    const errors: string[] = [];
    try {
      if (this.#config.globals) {
        for (const global of GLOBAL_NAMES) Reflect.set(globalThis, global, testRun.api[global]);
      }
      latest = evaluate(bundle);
      await latest;
      const { results, suiteErrors } = await testRun.run(async () => {
        for (const load of bundle.setupFiles) await load();
        const load = bundle.files[name];
        if (!load) throw new Error(`the bundle does not have ${name}`);
        await load();
      });
      tests = results;
      errors.push(...suiteErrors);
    } catch (error) {
      errors.push(describeError(error));
    }
    // Node reports an unhandled rejection only after the current turn.
    await new Promise<void>((resolve) => realTime.setImmediate(() => resolve()));

    testRun.dispose();
    output[Symbol.dispose]();
    await this.#snapshots.close();
    await scope.close();
    for (const error of this.#unhandled.splice(0)) {
      errors.push(`unhandled: ${describeError(error)}`);
    }
    const hasFailed = errors.length > 0 || tests.some(({ status }) => status === "failed");
    return {
      file: name,
      runner: "ffci",
      tests,
      error: errors.length > 0 ? errors.join("\n") : null,
      durationMs: realTime.now() - startedAt,
      console: hasFailed ? output.lines : [],
    };
  }

  /** What the last test file ran and read. */
  takeTrace(): Trace | null {
    if (!this.#coverage || !this.#inputs) return null;
    return { ranges: this.#coverage.take(), inputs: this.#inputs.take() };
  }

  /** How often each block ran in all test files so far. */
  takeCounts(): BlockCoverage | null {
    return this.#counts?.take() ?? null;
  }

  #createRequire(scope: FileScope, { api }: TestFileRun) {
    return (id: string): unknown => {
      if (id === "vitest") return api;
      const provided = scope.modules.get(id);
      if (provided) return provided;
      if (id.startsWith(RAW_PREFIX)) return this.#readRaw(id.slice(RAW_PREFIX.length));
      if (id.startsWith(MISSING_PREFIX)) {
        throw new Error(`Cannot find module '${id.slice(MISSING_PREFIX.length)}'`);
      }
      const module: unknown = this.#require(id);
      return this.#inputs ? this.#inputs.wrap(id, module) : module;
    };
  }

  #readRaw(file: string): string {
    this.#inputs?.addFile(file);
    const known = this.#rawTexts.get(file);
    if (known !== undefined) return known;
    const text = fs.readFileSync(file, "utf8");
    this.#rawTexts.set(file, text);
    return text;
  }
}
