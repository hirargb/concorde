import { importFromVitest } from "../projectRequire.ts";
import type { AssertionPlugin, SnapshotLibrary } from "./snapshots.ts";
import type { TitleFormat } from "./titles.ts";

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

interface Mock {
  mockClear(): void;
  mockReset(): void;
  mockRestore(): void;
}

/** Vitest 3 gives the set of all mocks, and vitest 4 gives a function for each action. */
interface SpyExports {
  readonly fn: AnyFunction;
  readonly spyOn: AnyFunction;
  readonly isMockFunction: (value: unknown) => boolean;
  readonly mocks?: Set<Mock>;
  readonly clearAllMocks?: () => void;
  readonly resetAllMocks?: () => void;
  readonly restoreAllMocks?: () => void;
}

export interface SpyLibrary {
  readonly fn: AnyFunction;
  readonly spyOn: AnyFunction;
  readonly isMockFunction: (value: unknown) => boolean;
  clearAllMocks(): void;
  resetAllMocks(): void;
  restoreAllMocks(): void;
  /** Restores all mocks and forgets them, so that the next file does not pay for them again. */
  forgetAllMocks(): void;
}

interface Chai {
  readonly expect: ((value: unknown, message?: string) => Assertion) & {
    extend(expect: unknown, matchers: object): void;
  };
  readonly assert: object;
  use(plugin: unknown): void;
}

interface ExpectLibrary {
  readonly JestExtend: unknown;
  readonly JestChaiExpect: unknown;
  readonly JestAsymmetricMatchers: unknown;
  readonly ChaiStyleAssertions?: unknown;
  readonly GLOBAL_EXPECT: symbol;
  readonly iterableEquality: unknown;
  readonly subsetEquality: unknown;
  readonly chai?: Chai;
  equals(a: unknown, b: unknown, testers: readonly unknown[]): boolean;
  getState(expect: unknown): MatcherState;
  setState(state: Partial<MatcherState>, expect: unknown): void;
}

export interface TestLibraries {
  readonly expect: Expect;
  readonly spies: SpyLibrary;
  readonly snapshots: SnapshotLibrary;
  readonly titles: TitleFormat;
  readonly isEqual: (a: unknown, b: unknown) => boolean;
  addAssertions(plugin: AssertionPlugin): void;
  /** The exports of vitest that need no state of the running file. */
  readonly passThrough: Readonly<Record<string, unknown>>;
}

export const NO_ASSERTIONS: MatcherState = {
  assertionCalls: 0,
  isExpectingAssertions: false,
  expectedAssertionsNumber: null,
};

/** Loads vitest's own matchers and spies from the project, so they behave as they do in vitest. */
export async function loadTestLibraries(root: string): Promise<TestLibraries> {
  const load = (name: string) => importFromVitest(root, name);
  // Vitest 4 moved these functions to a file of their own.
  const loadTitles = () => load("@vitest/utils/display").catch(() => load("@vitest/utils"));
  const [library, spies, snapshot, environment, chaiExports, expectType, titles]: [
    ExpectLibrary,
    SpyExports,
    Pick<SnapshotLibrary, "SnapshotClient" | "stripSnapshotIndentation" | "addSerializer">,
    Pick<SnapshotLibrary, "NodeSnapshotEnvironment">,
    Chai,
    { readonly expectTypeOf: unknown },
    TitleFormat,
  ] = await Promise.all([
    load("@vitest/expect"),
    load("@vitest/spy"),
    load("@vitest/snapshot"),
    load("@vitest/snapshot/environment"),
    load("chai"),
    load("expect-type"),
    loadTitles(),
  ]);
  const chai = library.chai ?? chaiExports;
  chai.use(library.JestExtend);
  chai.use(library.JestChaiExpect);
  if (library.ChaiStyleAssertions) chai.use(library.ChaiStyleAssertions);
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
    extend: (matchers: object) => chai.expect.extend(expect, matchers),
    unreachable: (message?: string) => {
      const reason = message ? ` "${message}"` : "";
      throw new Error(`expected${reason} not to be reached`);
    },
    addSnapshotSerializer: snapshot.addSerializer,
  });
  Reflect.set(globalThis, library.GLOBAL_EXPECT, expect);
  expect.setState(NO_ASSERTIONS);
  const testers = [library.iterableEquality, library.subsetEquality];
  return {
    expect,
    spies: toSpyLibrary(spies),
    snapshots: { ...snapshot, ...environment },
    titles,
    isEqual: (a, b) => library.equals(a, b, testers),
    addAssertions: (plugin) => chai.use(plugin),
    passThrough: {
      chai,
      assert: chai.assert,
      expectTypeOf: expectType.expectTypeOf,
      assertType: () => {},
    },
  };
}

function toSpyLibrary(spies: SpyExports): SpyLibrary {
  const { fn, spyOn, isMockFunction, mocks = new Set() } = spies;
  const forEach = (action: keyof Mock) => () => {
    for (const mock of mocks) mock[action]();
  };
  const restoreAllMocks = spies.restoreAllMocks ?? forEach("mockRestore");
  return {
    fn,
    spyOn,
    isMockFunction,
    clearAllMocks: spies.clearAllMocks ?? forEach("mockClear"),
    resetAllMocks: spies.resetAllMocks ?? forEach("mockReset"),
    restoreAllMocks,
    forgetAllMocks: () => {
      restoreAllMocks();
      mocks.clear();
    },
  };
}
