import { describeError } from "#shared/errors";
import type { IsolationScope } from "#shared/isolatedStore";
import type { TestResult, TestStatus } from "#shared/results";
import { realTime } from "#virtual-time/virtualClock";

import { type Expect, NO_ASSERTIONS } from "./libraries.ts";
import {
  containsOnly,
  describeSuites,
  type Hook,
  type Suite,
  type TestCase,
  type TestIdentity,
  type TestContext,
} from "./suite.ts";

export interface Isolation {
  push(scope: IsolationScope): void;
  pop(): void;
}

type Cleanup = () => unknown;

/** Thrown by context.skip(). */
const SKIP = Symbol("skip");

async function withTimeout(work: () => unknown, timeoutMs: number, what: string) {
  let timer: ReturnType<typeof realTime.setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    const fail = () => reject(new Error(`${what} timed out in ${timeoutMs}ms`));
    timer = realTime.setTimeout(fail, timeoutMs);
  });
  try {
    return await Promise.race([work(), timeout]);
  } finally {
    realTime.clearTimeout(timer);
  }
}

const isCleanup = (value: unknown): value is Cleanup => typeof value === "function";

/** Runs the collected suites in order, with vitest's rules for hooks and isolation. */
export class Executor {
  readonly results: TestResult[] = [];
  /** Problems of a hook that belongs to a suite and not to one test. */
  readonly suiteErrors: string[] = [];
  readonly #expect: Expect;
  readonly #isolation: Isolation;
  readonly #beforeTest: (test: TestIdentity) => void;
  #testCount = 0;
  #onFinished: Cleanup[] = [];
  #onFailed: Cleanup[] = [];

  constructor(
    expect: Expect,
    isolation: Isolation,
    beforeTest: (test: TestIdentity) => void = () => {},
  ) {
    this.#beforeTest = beforeTest;
    this.#expect = expect;
    this.#isolation = isolation;
  }

  onTestFinished(cleanup: Cleanup): void {
    this.#onFinished.push(cleanup);
  }

  onTestFailed(cleanup: Cleanup): void {
    this.#onFailed.push(cleanup);
  }

  async run(root: Suite): Promise<void> {
    await this.#runSuite(root, [], !containsOnly(root));
  }

  /** isSelected is false when an "only" elsewhere in the file excludes this suite's own tests. */
  async #runSuite(suite: Suite, parents: readonly Suite[], isSelected: boolean): Promise<void> {
    const suites = [...parents, suite];
    if (suite.mode === "skip") {
      this.#reportAll(suite, parents, "skipped", null);
      return;
    }
    this.#isolation.push("suite");
    const cleanups: Cleanup[] = [];
    try {
      await runHooks(suite.beforeAll, "beforeAll", cleanups);
      for (const task of suite.tasks) await this.#runTask(task, suites, isSelected);
    } catch (error) {
      // Only a hook throws here: a test reports its own errors.
      this.suiteErrors.push(`beforeAll: ${describeError(error)}`);
      this.#reportAll(suite, parents, "skipped", null);
    }
    try {
      await runHooks(suite.afterAll.toReversed(), "afterAll", []);
      for (const cleanup of cleanups.toReversed()) await cleanup();
    } catch (error) {
      this.suiteErrors.push(`afterAll: ${describeError(error)}`);
    }
    this.#isolation.pop();
  }

  async #runTask(task: Suite | TestCase, suites: readonly Suite[], isSelected: boolean) {
    if (task.kind === "suite") {
      const hasOnly = containsOnly(task);
      const selectsAll = isSelected || (task.mode === "only" && !hasOnly);
      if (selectsAll || hasOnly) await this.#runSuite(task, suites, selectsAll);
      else this.#reportAll(task, suites, "skipped", null);
    } else if (task.mode === "skip" || !(isSelected || task.mode === "only")) {
      this.#report(titleOf(suites, task.name), "skipped", 0, null);
    } else {
      await this.#runTest(task, suites);
    }
  }

  async #runTest(test: TestCase, suites: readonly Suite[]): Promise<void> {
    const start = realTime.now();
    const id = ++this.#testCount;
    let retries = 0;
    let attempt = await this.#attemptTest(test, suites, id);
    while (attempt.errors.length > 0 && retries < test.retry) {
      retries++;
      attempt = await this.#attemptTest(test, suites, id);
    }
    const { errors, isSkipped } = attempt;
    this.results.push({
      name: titleOf(suites, test.name),
      status: errors.length > 0 ? "failed" : isSkipped ? "skipped" : "passed",
      durationMs: realTime.now() - start,
      detail: errors.length > 0 ? errors.map(describeError).join("\n") : null,
      ...(retries > 0 && { retries }),
    });
  }

  /** One try of a test, with all its hooks. */
  async #attemptTest(test: TestCase, suites: readonly Suite[], id: number) {
    const cleanups: Cleanup[] = [];
    const errors: unknown[] = [];
    let isSkipped = false;
    const attempt = async (work: () => unknown) => {
      try {
        await work();
      } catch (error) {
        if (error === SKIP) isSkipped = true;
        else errors.push(error);
      }
    };

    const context: TestContext = {
      expect: this.#expect,
      task: { name: test.name, suite: describeSuites(suites.slice(1)) },
      skip: () => {
        throw SKIP;
      },
      onTestFinished: (cleanup: Cleanup) => this.onTestFinished(cleanup),
      onTestFailed: (cleanup: Cleanup) => this.onTestFailed(cleanup),
    };
    this.#onFinished = [];
    this.#onFailed = [];
    this.#isolation.push("test");
    await attempt(async () => {
      const names = [...suites.slice(1).map((suite) => suite.name), test.name];
      this.#beforeTest({ id, names });
      this.#expect.setState({ ...NO_ASSERTIONS, currentTestName: names.join(" > ") });
      for (const suite of suites) await runHooks(suite.beforeEach, "beforeEach", cleanups, context);
      const body = () => withTimeout(() => test.body(context), test.timeoutMs, "Test");
      if (test.mustFail) await mustThrow(body);
      else await body();
      this.#checkAssertionCount();
    });
    for (const suite of suites.toReversed()) {
      for (const hook of suite.afterEach.toReversed()) {
        await attempt(() => runHooks([hook], "afterEach", [], context));
      }
    }
    for (const cleanup of cleanups.toReversed()) await attempt(cleanup);
    for (const cleanup of this.#onFinished.toReversed()) await attempt(cleanup);
    if (errors.length > 0) {
      for (const cleanup of this.#onFailed.toReversed()) await attempt(cleanup);
    }
    this.#isolation.pop();
    return { errors, isSkipped };
  }

  #checkAssertionCount(): void {
    const state = this.#expect.getState();
    const { assertionCalls, expectedAssertionsNumber } = state;
    if (expectedAssertionsNumber !== null && expectedAssertionsNumber !== assertionCalls) {
      throw new Error(`expected ${expectedAssertionsNumber} assertions, got ${assertionCalls}`);
    }
    if (state.isExpectingAssertions && assertionCalls === 0) {
      throw new Error("expected at least one assertion");
    }
  }

  #report(name: string, status: TestStatus, durationMs: number, detail: string | null): void {
    this.results.push({ name, status, durationMs, detail });
  }

  #reportAll(
    suite: Suite,
    parents: readonly Suite[],
    status: TestStatus,
    detail: string | null,
  ): void {
    const suites = [...parents, suite];
    for (const task of suite.tasks) {
      if (task.kind === "suite") this.#reportAll(task, suites, status, detail);
      else this.#report(titleOf(suites, task.name), status, 0, detail);
    }
  }
}

async function mustThrow(body: () => Promise<unknown>): Promise<void> {
  try {
    await body();
  } catch (error) {
    if (error === SKIP) throw error;
    return;
  }
  throw new Error("Expect test to fail");
}

async function runHooks(
  hooks: readonly Hook[],
  kind: string,
  cleanups: Cleanup[],
  context?: TestContext,
): Promise<void> {
  for (const hook of hooks) {
    const result = await withTimeout(() => hook.body(context), hook.timeoutMs, `${kind} hook`);
    if (isCleanup(result)) cleanups.push(result);
  }
}

/** The names from the outer suite to the test. The first suite is the file and has no name. */
const titleOf = (suites: readonly Suite[], name: string) =>
  [...suites.slice(1).map((suite) => suite.name), name].join(" ");
