/** What a test can read about itself. */
export interface TaskInfo {
  readonly name: string;
  readonly suite: SuiteInfo | undefined;
}

interface SuiteInfo {
  readonly name: string;
  readonly suite: SuiteInfo | undefined;
}

export const describeSuites = (suites: readonly Suite[]) =>
  suites.reduce<SuiteInfo | undefined>((suite, { name }) => ({ name, suite }), undefined);

export interface TestContext {
  readonly expect: unknown;
  readonly task: TaskInfo;
  readonly skip: () => never;
  readonly onTestFinished: (cleanup: () => unknown) => void;
  readonly onTestFailed: (cleanup: () => unknown) => void;
}

export type TestBody = (context: TestContext) => unknown;
/** A hook of a test gets the same context as the test. */
export type HookBody = (context?: TestContext) => unknown;
export type Mode = "run" | "skip" | "only";

/** Where a test is, for the parts that need its identity. */
export interface TestIdentity {
  /** A number that no other test of the file has. */
  readonly id: number;
  /** The names from the outer suite to the test. */
  readonly names: readonly string[];
}

export interface Hook {
  readonly body: HookBody;
  readonly timeoutMs: number;
}

export interface TestCase {
  readonly kind: "test";
  readonly name: string;
  readonly mode: Mode;
  readonly body: TestBody;
  readonly timeoutMs: number;
  /** How often the test may run again after a failure. */
  readonly retry: number;
  /** The test passes only when its body throws. */
  readonly mustFail: boolean;
}

export interface Suite {
  readonly kind: "suite";
  readonly name: string;
  readonly mode: Mode;
  readonly tasks: (Suite | TestCase)[];
  readonly beforeAll: Hook[];
  readonly beforeEach: Hook[];
  readonly afterEach: Hook[];
  readonly afterAll: Hook[];
}

export type HookKind = "beforeAll" | "beforeEach" | "afterEach" | "afterAll";

export const createSuite = (name: string, mode: Mode): Suite => ({
  kind: "suite",
  name,
  mode,
  tasks: [],
  beforeAll: [],
  beforeEach: [],
  afterEach: [],
  afterAll: [],
});

/** True when the suite has an "only" below it, which turns off everything else in the file. */
export const containsOnly = (suite: Suite): boolean =>
  suite.tasks.some((task) => task.mode === "only" || (task.kind === "suite" && containsOnly(task)));
