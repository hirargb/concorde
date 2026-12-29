import type { TestResult } from "../results.ts";
import type { VirtualClock } from "../virtualClock.ts";
import { Collector, type Timeouts } from "./collector.ts";
import { Executor, type Isolation } from "./executor.ts";
import type { TestLibraries } from "./libraries.ts";
import { createVi } from "./vi.ts";

export interface TestFileRun {
  /** What `import ... from "vitest"` gives to the test file. */
  readonly api: object;
  run(load: () => Promise<unknown>): Promise<readonly TestResult[]>;
  /** Removes the spies and the fixed time that the file left behind. */
  dispose(): void;
}

export function createTestFileRun(
  { expect, spies }: TestLibraries,
  clock: VirtualClock,
  isolation: Isolation,
  timeouts: Timeouts,
): TestFileRun {
  const collector = new Collector(timeouts);
  const executor = new Executor(expect, isolation);
  const vi = createVi(spies, clock, collector);
  const api = {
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
    vi,
    vitest: vi,
  };
  return {
    api: rejectUnknownNames(api),
    async run(load) {
      await load();
      await executor.run(collector.root);
      return executor.results;
    },
    dispose() {
      vi.restoreAllMocks();
      vi.useRealTimers();
      spies.mocks.clear();
    },
  };
}

/** Without this, a test that uses a missing API would get undefined and fail with a poor message. */
function rejectUnknownNames(api: object): object {
  const bundlerProbes = new Set<string | symbol>(["__esModule", "default"]);
  return new Proxy(api, {
    get(target, name) {
      if (name in target || typeof name === "symbol" || bundlerProbes.has(name)) {
        return Reflect.get(target, name);
      }
      throw new Error(`vitest.${name} is not supported by ffci`);
    },
  });
}
