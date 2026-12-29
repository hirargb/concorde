import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as vm from "node:vm";

import { D1Database } from "../d1/database.ts";
import type { History } from "../d1/history.ts";
import { describeError } from "../errors.ts";
import type { IsolatedStore } from "../isolatedStore.ts";
import { BUNDLE_NAME, RAW_PREFIX } from "../project/bundle.ts";
import type { ProjectConfig } from "../project/config.ts";
import { R2Bucket } from "../r2.ts";
import type { FileResult, TestResult } from "../results.ts";
import { realTime, VirtualClock } from "../virtualClock.ts";
import type { Isolation } from "../vitest/executor.ts";
import { createTestFileRun } from "../vitest/index.ts";
import type { TestLibraries } from "../vitest/libraries.ts";
import { createCloudflareTest } from "./cloudflareTest.ts";
import { ConsoleCapture } from "./consoleCapture.ts";
import { installWorkersGlobals, rememberGlobals } from "./globals.ts";

interface BundleExports {
  main(): ReturnType<Parameters<typeof createCloudflareTest>[1]>;
  readonly files: Readonly<Record<string, () => Promise<unknown>>>;
}

type BundleFunction = (
  require: (id: string) => unknown,
  module: { exports: BundleExports },
  exports: BundleExports,
) => void;

const NO_ISOLATION: Isolation = { push() {}, pop() {} };

/** Runs one test file after another in this process, each with new modules, storage and globals. */
export class TestFileRunner {
  readonly #config: ProjectConfig;
  readonly #libraries: TestLibraries;
  readonly #history: History;
  readonly #evaluateBundle: BundleFunction;
  readonly #clock = new VirtualClock();
  readonly #restoreGlobals: () => void;
  readonly #require = createRequire(import.meta.url);
  readonly #rawTexts = new Map<string, string>();
  readonly #unhandled: unknown[] = [];

  constructor(config: ProjectConfig, libraries: TestLibraries, history: History, code: string) {
    this.#config = config;
    this.#libraries = libraries;
    this.#history = history;
    const wrapped = `(function (require, module, exports) {${code}\n})`;
    this.#evaluateBundle = new vm.Script(wrapped, { filename: BUNDLE_NAME }).runInThisContext();
    process.on("unhandledRejection", (error) => this.#unhandled.push(error));
    process.on("uncaughtException", (error) => this.#unhandled.push(error));
    installWorkersGlobals();
    this.#clock.install();
    this.#restoreGlobals = rememberGlobals();
  }

  async run(file: string): Promise<FileResult> {
    const startedAt = realTime.now();
    const { env, stores } = this.#createEnvironment();
    const output = new ConsoleCapture();
    const testRun = createTestFileRun(
      this.#libraries,
      this.#clock,
      this.#config.isolatedStorage ? isolate(stores) : NO_ISOLATION,
      this.#config,
    );
    let tests: readonly TestResult[] = [];
    const errors: string[] = [];
    try {
      const { files } = this.#evaluate(env, testRun.api);
      const load = files[file];
      if (!load) throw new Error(`the bundle does not have ${file}`);
      tests = await testRun.run(load);
    } catch (error) {
      errors.push(describeError(error));
    }
    // Node reports an unhandled rejection only after the current turn.
    await new Promise<void>((resolve) => realTime.setImmediate(() => resolve()));

    testRun.dispose();
    output[Symbol.dispose]();
    this.#restoreGlobals();
    this.#clock.reset();
    for (const store of stores) store[Symbol.dispose]();
    for (const error of this.#unhandled.splice(0)) {
      errors.push(`unhandled: ${describeError(error)}`);
    }
    const hasFailed = errors.length > 0 || tests.some(({ status }) => status === "failed");
    return {
      file,
      tests,
      error: errors.length > 0 ? errors.join("\n") : null,
      durationMs: realTime.now() - startedAt,
      console: hasFailed ? output.lines : [],
    };
  }

  #createEnvironment() {
    const env: Record<string, unknown> = { ...this.#config.vars };
    const stores: IsolatedStore[] = [];
    const bind = (binding: string, store: IsolatedStore) => {
      env[binding] = store;
      stores.push(store);
    };
    // Two writes never share a millisecond on D1, because each one is a round trip.
    const onWrite = () => this.#clock.advance(1);
    for (const binding of this.#config.d1Bindings) {
      bind(binding, new D1Database({ history: this.#history, onWrite }));
    }
    for (const binding of this.#config.r2Bindings) bind(binding, new R2Bucket());
    return { env, stores };
  }

  #evaluate(env: object, vitest: object): BundleExports {
    const module = { exports: {} as BundleExports };
    const cloudflareTest = createCloudflareTest(env, () => module.exports.main());
    const load = (id: string): unknown => {
      if (id === "vitest") return vitest;
      if (id === "cloudflare:test") return cloudflareTest;
      if (id.startsWith(RAW_PREFIX)) return this.#readRaw(id.slice(RAW_PREFIX.length));
      return this.#require(id);
    };
    this.#evaluateBundle(load, module, module.exports);
    return module.exports;
  }

  #readRaw(file: string): string {
    const known = this.#rawTexts.get(file);
    if (known !== undefined) return known;
    const text = fs.readFileSync(file, "utf8");
    this.#rawTexts.set(file, text);
    return text;
  }
}

const isolate = (stores: readonly IsolatedStore[]): Isolation => ({
  push: (scope) => stores.forEach((store) => store.push(scope)),
  pop: () => stores.forEach((store) => store.pop()),
});
