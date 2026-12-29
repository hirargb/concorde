import { importFromVitest, requireFromVitest } from "#shared/projectRequire";

import { type BundledLibraries, loadBundledLibraries } from "./bundledLibraries.ts";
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

type Library = Omit<
  ExpectLibrary,
  "JestExtend" | "JestChaiExpect" | "JestAsymmetricMatchers" | "ChaiStyleAssertions" | "chai"
>;

/** The parts of vitest that this project uses, from any version of it. */
interface VitestParts {
  readonly library: Library;
  readonly spies: SpyExports;
  readonly snapshot: SnapshotLibrary;
  readonly chai: Chai;
  readonly expectTypeOf: unknown;
  readonly titles: TitleFormat;
}

async function loadPackages(root: string): Promise<VitestParts> {
  const load = (name: string) => importFromVitest(root, name);
  // Vitest 4 moved these functions to a file of their own.
  const loadTitles = () => load("@vitest/utils/display").catch(() => load("@vitest/utils"));
  const [library, spies, snapshot, environment, chaiExports, expectType, titles] =
    await Promise.all([
      load("@vitest/expect"),
      load("@vitest/spy"),
      load("@vitest/snapshot"),
      load("@vitest/snapshot/environment"),
      load("chai"),
      load("expect-type"),
      loadTitles(),
    ]);
  const chai: Chai = library.chai ?? chaiExports;
  chai.use(library.JestExtend);
  chai.use(library.JestChaiExpect);
  if (library.ChaiStyleAssertions) chai.use(library.ChaiStyleAssertions);
  chai.use(library.JestAsymmetricMatchers);
  const { expectTypeOf } = expectType;
  return { library, spies, snapshot: { ...snapshot, ...environment }, chai, expectTypeOf, titles };
}

interface Vitest5Parts extends Library, SnapshotLibrary {
  readonly index: Pick<VitestParts, "chai" | "expectTypeOf">;
  readonly spies: SpyExports;
  format(values: readonly unknown[], options: { truncate: number }): string;
  inspect(value: unknown, options: { truncate: number }): string;
  truncateString(text: string, length: number): string;
}

/** Vitest 5 shortens long values in titles, and shows a text without quotes. */
const TITLE_LENGTH = 40;

async function loadVitest5(root: string): Promise<VitestParts> {
  const parts = (await loadBundledLibraries(root)) as BundledLibraries & Vitest5Parts;
  const { index, spies, format, inspect, truncateString } = parts;
  return {
    library: parts,
    spies,
    snapshot: parts,
    // It already has the matchers of vitest, because index.js adds them.
    chai: index.chai,
    expectTypeOf: index.expectTypeOf,
    titles: {
      format: (template, ...values) => format([template, ...values], { truncate: TITLE_LENGTH }),
      objDisplay: (value) =>
        typeof value === "string"
          ? truncateString(value, TITLE_LENGTH)
          : inspect(value, { truncate: TITLE_LENGTH }),
    },
  };
}

/** Loads vitest's own matchers and spies from the project, so they behave as they do in vitest. */
export async function loadTestLibraries(root: string): Promise<TestLibraries> {
  const { version } = requireFromVitest(root)("vitest/package.json");
  const { library, spies, snapshot, chai, expectTypeOf, titles } =
    Number.parseInt(version, 10) >= 5 ? await loadVitest5(root) : await loadPackages(root);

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
    snapshots: snapshot,
    titles,
    isEqual: (a, b) => library.equals(a, b, testers),
    addAssertions: (plugin) => chai.use(plugin),
    passThrough: {
      chai,
      assert: chai.assert,
      expectTypeOf,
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
