import type { ProjectConfig } from "../project/config.ts";
import { Collector } from "./collector.ts";
import { Executor, type Isolation } from "./executor.ts";
import type { TestLibraries } from "./libraries.ts";
import type { Snapshots } from "./snapshots.ts";
import { createVi } from "./vi.ts";

export interface TestFileRun {
  /** What `import ... from "vitest"` gives to the test file. */
  readonly api: Readonly<Record<string, unknown>>;
  run(load: () => Promise<unknown>): Promise<Pick<Executor, "results" | "suiteErrors">>;
  /** Removes the spies, the stubs and the fake time that the file left behind. */
  dispose(): void;
}

export function createTestFileRun(
  { expect, spies, titles, passThrough }: TestLibraries,
  config: Pick<ProjectConfig, "testTimeout" | "hookTimeout" | "retry" | "retry" | "mocks">,
  isolation: Isolation,
  snapshots: Snapshots,
  resetModules: () => void,
): TestFileRun {
  const collector = new Collector(config, titles);
  const { vi, beforeTest, dispose } = createVi(spies, collector, resetModules);
  const executor = new Executor(expect, isolation, (test) => {
    snapshots.startTest(test);
    beforeTest(config.mocks);
  });
  const viApi = rejectUnknownNames("vi", vi);
  const api = {
    ...passThrough,
    describe: collector.describe,
    suite: collector.describe,
    it: collector.it,
    test: collector.it,
    beforeAll: collector.hook("beforeAll"),
    beforeEach: collector.hook("beforeEach"),
    afterEach: collector.hook("afterEach"),
    afterAll: collector.hook("afterAll"),
    onTestFinished: (cleanup: () => unknown) => executor.onTestFinished(cleanup),
    onTestFailed: (cleanup: () => unknown) => executor.onTestFailed(cleanup),
    expect,
    vi: viApi,
    vitest: viApi,
  };
  return {
    api: rejectUnknownNames("vitest", api),
    async run(load) {
      await load();
      await collector.collect();
      await executor.run(collector.root);
      return executor;
    },
    dispose,
  };
}

/** Names that a bundler, a promise or a printer looks for on every object. */
const PROBES = new Set(["__esModule", "default", "then", "toJSON", "constructor"]);

/**
 * Without this, a test that uses a missing API would get undefined and fail with a poor message.
 * The check is on the prototype, because the bundle copies the properties and keeps the prototype.
 */
export function rejectUnknownNames<T extends object>(owner: string, api: T): T {
  const reject = new Proxy(Object.create(null), {
    get(_target, name) {
      if (typeof name === "symbol" || PROBES.has(name) || name in Object.prototype) {
        return Reflect.get(Object.prototype, name);
      }
      throw new Error(`${owner}.${name} is not supported by ffci`);
    },
  });
  return Object.setPrototypeOf(api, reject);
}
