import type { RunReport } from "./runTests.ts";

/** The part of vitest's JSON report that the comparison reads. */
export interface VitestReport {
  readonly testResults: readonly {
    readonly name: string;
    readonly assertionResults: readonly { readonly fullName: string; readonly status: string }[];
  }[];
}

export interface Difference {
  readonly test: string;
  readonly fast: string;
  readonly vitest: string;
}

/** Names are not unique, so each name has a sorted list of statuses. */
class Statuses {
  readonly #byTest = new Map<string, string[]>();

  add(file: string, test: string, status: string): void {
    const key = `${file} > ${test}`;
    this.#byTest.set(key, [...(this.#byTest.get(key) ?? []), status].sort());
  }

  get tests(): string[] {
    return [...this.#byTest.keys()];
  }

  of(test: string): string[] {
    return this.#byTest.get(test) ?? ["absent"];
  }
}

/** Compares a run of this tool with the reports of vitest, test by test. */
export function compareReports(
  fastReport: Pick<RunReport, "files">,
  vitestReports: readonly VitestReport[],
): { readonly agreed: number; readonly differences: readonly Difference[] } {
  const fast = new Statuses();
  const vitest = new Statuses();
  for (const { file, tests } of fastReport.files) {
    for (const { name, status } of tests) fast.add(file, name, status);
  }
  for (const { name, assertionResults } of vitestReports.flatMap((report) => report.testResults)) {
    // vitest reports absolute paths, and the copy that it ran in may be somewhere else.
    const file = name.slice(name.lastIndexOf("/test/") + 1);
    for (const { fullName, status } of assertionResults) {
      vitest.add(file, fullName, status === "pending" ? "skipped" : status);
    }
  }

  let agreed = 0;
  const differences: Difference[] = [];
  for (const test of new Set([...fast.tests, ...vitest.tests])) {
    const ours = fast.of(test);
    const theirs = vitest.of(test).join();
    if (ours.join() === theirs) agreed += ours.length;
    else differences.push({ test, fast: ours.join(), vitest: theirs });
  }
  return { agreed, differences };
}
