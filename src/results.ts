export type TestStatus = "passed" | "failed" | "skipped" | "deferred";

export interface TestResult {
  readonly name: string;
  readonly status: TestStatus;
  readonly durationMs: number;
  /** Why the test failed, or why it is deferred. */
  readonly detail: string | null;
  /** How often it failed before it passed or before the last failure. */
  readonly retries?: number;
}

export interface FileResult {
  readonly file: string;
  /** Vitest runs the files that this tool cannot run or that failed. */
  readonly runner: "ffci" | "vitest";
  readonly tests: readonly TestResult[];
  /** A problem with the file itself, not with one test. */
  readonly error: string | null;
  readonly durationMs: number;
  /** Console lines, kept only when something failed. */
  readonly console: readonly string[];
  /** The file did not run, because no change affects it. This is the result of its last pass. */
  readonly isReused?: boolean;
}

export const failedFile = (file: string, error: string): FileResult => ({
  file,
  runner: "ffci",
  tests: [],
  error,
  durationMs: 0,
  console: [],
});
