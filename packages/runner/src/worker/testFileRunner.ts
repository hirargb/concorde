import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { BlockCounts, type BlockCoverage } from "#coverage/blockCounts";
import { NodePlatform } from "#platforms/nodePlatform";
import type { FileScope, Platform } from "#platforms/platform";
import { WorkersPlatform } from "#platforms/workersPlatform";
import {
  BUNDLE_NAME,
  BUNDLE_PARAMETERS,
  MISSING_PREFIX,
  MODULE_NAMES,
  RAW_PREFIX,
} from "#project/bundle";
import type { ProjectConfig } from "#project/config";
import type { TestFile } from "#project/testFiles";
import { FunctionCoverage } from "#selection/coverage";
import { InputTracker } from "#selection/inputs";
import type { Trace } from "#selection/records";
import { describeError } from "#shared/errors";
import type { FileResult, TestResult } from "#shared/results";
import { realTime } from "#virtual-time/virtualClock";
import type { TestLibraries } from "#vitest-runtime/libraries";
import { snapshotFile, Snapshots } from "#vitest-runtime/snapshots";
import { createTestFileRun, type TestFileRun } from "#vitest-runtime/testFileRun";
import type { History } from "#workers-runtime/d1/history";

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
    this.#require = NodeModule.createRequire(NodePath.join(root, "package.json"));
    const start = `"use strict"; var ${MODULE_NAMES.join(", ")};`;
    const header = `(async function (${BUNDLE_PARAMETERS.join(", ")}) {${start}`;
    this.#coverage = trace ? new FunctionCoverage(BUNDLE_NAME, header.length) : null;
    this.#inputs = trace ? new InputTracker() : null;
    this.#counts = coverage ? new BlockCounts(BUNDLE_NAME, header.length) : null;
    const wrapped = `${header}${code}\n})`;
    this.#evaluateBundle = new NodeVM.Script(wrapped, { filename: BUNDLE_NAME }).runInThisContext();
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
    await this.#snapshots.open(NodePath.join(this.#root, name));
    this.#inputs?.addFile(snapshotFile(NodePath.join(this.#root, name)));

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
    const text = NodeFS.readFileSync(file, "utf8");
    this.#rawTexts.set(file, text);
    return text;
  }
}
