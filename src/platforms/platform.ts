import type { InputTracker } from "../selection/inputs.ts";
import type { Isolation } from "../vitest/executor.ts";

/** What a platform gives to one test file. */
export interface FileScope {
  readonly isolation: Isolation;
  /** The modules that only this platform has, such as `cloudflare:test`. */
  readonly modules: ReadonlyMap<string, object>;
  close(): Promise<void>;
}

/** The place where tests run: a simulated Worker, or Node with an optional DOM. */
export interface Platform {
  open(
    environment: string,
    loadMain: () => Promise<unknown>,
    inputs: InputTracker | null,
  ): Promise<FileScope>;
}

export const NO_ISOLATION: Isolation = { push() {}, pop() {} };
