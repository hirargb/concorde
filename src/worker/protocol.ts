import type { UsedPath } from "../d1/history.ts";
import type { PreparedState } from "../d1/preparedState.ts";
import type { ProjectConfig } from "../project/config.ts";
import type { TestFile } from "../project/testFiles.ts";
import type { BlockCoverage } from "../coverage/blockCounts.ts";
import type { FileResult } from "../results.ts";
import type { Trace } from "../selection/records.ts";

export interface StatementPath {
  readonly id: number;
  readonly statements: readonly string[];
}

export interface TracedResult {
  readonly result: FileResult;
  readonly trace: Trace | null;
}

export interface WorkerSummary {
  readonly usedPaths: readonly UsedPath[];
  readonly counts: BlockCoverage | null;
}

/** What the parent can ask of a worker process, and the reply to each request. */
export interface Exchanges {
  /** Load the test libraries and prepare the database states that several files start from. */
  prepare: {
    readonly request: {
      readonly root: string;
      readonly directory: string;
      readonly paths: readonly StatementPath[];
    };
    readonly reply: readonly PreparedState[];
  };
  /** Load what the environment of the tests needs, such as jsdom. */
  warm: {
    readonly request: { readonly root: string; readonly environments: readonly string[] };
    readonly reply: null;
  };
  load: {
    readonly request: {
      readonly root: string;
      readonly directory: string;
      readonly script: string;
      readonly config: ProjectConfig;
      readonly states: readonly PreparedState[];
      /** Follow which functions run and which files are read. */
      readonly trace: boolean;
      /** Count how often each block of the bundle runs. */
      readonly coverage: boolean;
    };
    readonly reply: null;
  };
  run: { readonly request: TestFile; readonly reply: TracedResult };
  finish: { readonly request: null; readonly reply: WorkerSummary };
}

export type ExchangeKind = keyof Exchanges;

export type Request = {
  [Kind in ExchangeKind]: { readonly kind: Kind; readonly payload: Exchanges[Kind]["request"] };
}[ExchangeKind];

export interface Reply<Kind extends ExchangeKind = ExchangeKind> {
  readonly reply: Exchanges[Kind]["reply"];
}
