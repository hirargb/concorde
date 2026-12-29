export interface TestContext {
  readonly expect: unknown;
  readonly task: { readonly name: string };
  readonly skip: () => never;
}

export type TestBody = (context: TestContext) => unknown;
export type HookBody = () => unknown;
export type Mode = "run" | "skip" | "only";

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
