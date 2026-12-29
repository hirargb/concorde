export type TestStatus = "passed" | "failed" | "skipped" | "deferred";

export interface TestResult {
  readonly name: string;
  readonly status: TestStatus;
  readonly durationMs: number;
  /** Why the test failed, or why it is deferred. */
  readonly detail: string | null;
}

export interface FileResult {
  readonly file: string;
  readonly tests: readonly TestResult[];
  /** A problem with the file itself, not with one test. */
  readonly error: string | null;
  readonly durationMs: number;
  /** Console lines, kept only when something failed. */
  readonly console: readonly string[];
}

export const failedFile = (file: string, error: string): FileResult => ({
  file,
  tests: [],
  error,
  durationMs: 0,
  console: [],
});
