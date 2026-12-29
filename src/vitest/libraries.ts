import { createRequire } from "node:module";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

type AnyFunction = (...args: never[]) => unknown;

/** The part of a chai assertion that this project touches. The tests use the rest. */
type Assertion = object;

export interface MatcherState {
  assertionCalls: number;
  isExpectingAssertions: boolean;
  expectedAssertionsNumber: number | null;
  currentTestName?: string;
}

export interface Expect {
  (value: unknown, message?: string): Assertion;
  getState(): MatcherState;
  setState(state: Partial<MatcherState>): void;
  assertions(count: number): void;
  hasAssertions(): void;
}

export interface Mock {
  mockClear(): void;
  mockReset(): void;
  mockRestore(): void;
}

export interface SpyLibrary {
  readonly fn: AnyFunction;
  readonly spyOn: AnyFunction;
  readonly isMockFunction: (value: unknown) => boolean;
  readonly mocks: Set<Mock>;
}

interface Chai {
  readonly expect: ((value: unknown, message?: string) => Assertion) & object;
  use(plugin: unknown): void;
}

interface ExpectLibrary {
  readonly JestExtend: unknown;
  readonly JestChaiExpect: unknown;
  readonly JestAsymmetricMatchers: unknown;
  readonly GLOBAL_EXPECT: symbol;
  getState(expect: unknown): MatcherState;
  setState(state: Partial<MatcherState>, expect: unknown): void;
}

export interface TestLibraries {
  readonly expect: Expect;
  readonly spies: SpyLibrary;
}

export const NO_ASSERTIONS: MatcherState = {
  assertionCalls: 0,
  isExpectingAssertions: false,
  expectedAssertionsNumber: null,
};

/** Loads vitest's own matchers and spies from the project, so they behave as they do in vitest. */
export async function loadTestLibraries(root: string): Promise<TestLibraries> {
  const require = createRequire(path.join(root, "node_modules/vitest/package.json"));
  const load = (name: string) => import(pathToFileURL(require.resolve(name)).href);
  const [library, spies, chai]: [ExpectLibrary, SpyLibrary, Chai] = await Promise.all([
    load("@vitest/expect"),
    load("@vitest/spy"),
    load("chai"),
  ]);
  chai.use(library.JestExtend);
  chai.use(library.JestChaiExpect);
  chai.use(library.JestAsymmetricMatchers);

  const check = (value: unknown, message?: string) => {
    expect.setState({ assertionCalls: expect.getState().assertionCalls + 1 });
    return chai.expect(value, message);
  };
  const expect: Expect = Object.assign(check, chai.expect, {
    getState: () => library.getState(expect),
    setState: (state: Partial<MatcherState>) => library.setState(state, expect),
    assertions: (count: number) => expect.setState({ expectedAssertionsNumber: count }),
    hasAssertions: () => expect.setState({ isExpectingAssertions: true }),
  });
  Reflect.set(globalThis, library.GLOBAL_EXPECT, expect);
  expect.setState(NO_ASSERTIONS);
  return { expect, spies };
}
