import type * as NodeSqlite from "node:sqlite";

import type { IsolatedStore, IsolationScope } from "#shared/isolatedStore";

import { Connection, type Execution, SqlError } from "./connection.ts";
import { History, type Outcome, type Step } from "./history.ts";
import { type Cell, type Row, toBoundValue } from "./sql.ts";

/** Replaying fewer statements than this costs less than an image. */
const WORTH_AN_IMAGE = 20;

export interface D1Meta {
  readonly served_by: string;
  readonly duration: number;
  readonly changes: number;
  readonly last_row_id: number;
  readonly changed_db: boolean;
  readonly size_after: number;
  readonly rows_read: number;
  readonly rows_written: number;
}

export interface D1Result {
  readonly success: true;
  readonly results: Row[];
  readonly meta: D1Meta;
}

interface Executor {
  run(sql: string, params: readonly NodeSqlite.SQLInputValue[]): D1Result;
  raw(sql: string, params: readonly NodeSqlite.SQLInputValue[], withColumnNames: boolean): Cell[][];
}

export class D1PreparedStatement {
  readonly #executor: Executor;
  readonly sql: string;
  readonly params: readonly NodeSqlite.SQLInputValue[];

  constructor(executor: Executor, sql: string, params: readonly NodeSqlite.SQLInputValue[] = []) {
    this.#executor = executor;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    return new D1PreparedStatement(this.#executor, this.sql, values.map(toBoundValue));
  }

  async run(): Promise<D1Result> {
    return this.#executor.run(this.sql, this.params);
  }

  async all(): Promise<D1Result> {
    return this.#executor.run(this.sql, this.params);
  }

  async first(column?: string): Promise<Row | Cell> {
    const [row] = this.#executor.run(this.sql, this.params).results;
    if (!row) return null;
    if (column === undefined) return row;
    const cell = row[column];
    if (cell === undefined) throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`);
    return cell;
  }

  async raw(options?: { readonly columnNames?: boolean }): Promise<Cell[][]> {
    return this.#executor.raw(this.sql, this.params, options?.columnNames === true);
  }
}

export interface D1DatabaseOptions {
  readonly history?: History;
  /** Called after each round trip that changed rows. */
  readonly onWrite?: () => void;
}

interface Level {
  readonly step: Step | null;
  readonly wasConnected: boolean;
}

/** D1 on SQLite in memory, with the storage isolation of vitest-pool-workers. */
export class D1Database implements IsolatedStore {
  readonly #onWrite: () => void;
  readonly #levels: Level[] = [];
  #connection: Connection | null = null;
  /** The recorded state this database is in, until it does work that is not recorded. */
  #step: Step | null;
  #isCounted = false;
  readonly #executor: Executor = {
    run: (sql, params) => reportD1Errors(() => toResult(this.#query(sql, params))),
    raw: (sql, params, withColumnNames) =>
      reportD1Errors(() => {
        const { rows } = this.#unrecorded((connection) => connection.queryArrays(sql, params));
        return withColumnNames ? [this.#connect().columnNames(sql), ...rows] : rows;
      }),
  };

  constructor({ history = new History(), onWrite = () => {} }: D1DatabaseOptions = {}) {
    this.#step = history.start;
    this.#onWrite = onWrite;
  }

  prepare(sql: string): D1PreparedStatement {
    return new D1PreparedStatement(this.#executor, String(sql));
  }

  async batch(statements: readonly D1PreparedStatement[]): Promise<D1Result[]> {
    return reportD1Errors(() => {
      const { executions } = this.#unrecorded((connection) => {
        const executions = connection.atomically(() =>
          statements.map(({ sql, params }) => connection.query(sql, params)),
        );
        return { executions, changes: executions.reduce((sum, { changes }) => sum + changes, 0) };
      });
      return executions.map(toResult);
    });
  }

  async exec(text: string): Promise<{ count: number; duration: number }> {
    const lines = text.split("\n").filter((line) => line.trim() !== "");
    for (const line of lines) this.#executor.run(line, []);
    return { count: lines.length, duration: 0 };
  }

  withSession() {
    return {
      prepare: (sql: string) => this.prepare(sql),
      batch: (statements: readonly D1PreparedStatement[]) => this.batch(statements),
      getBookmark: () => null,
    };
  }

  push(scope: IsolationScope): void {
    // Each test rolls back to a savepoint, which costs less than loading the image again.
    if (scope === "test") this.#connect();
    this.#levels.push({ step: this.#step, wasConnected: this.#connection !== null });
    this.#connection?.savepoint(`isolation_${this.#levels.length}`);
    if (scope === "test") this.#leaveHistory();
  }

  pop(): void {
    const name = `isolation_${this.#levels.length}`;
    const level = this.#levels.pop();
    if (!level) throw new Error("pop() without push()");
    if (level.wasConnected) this.#connection?.rollback(name);
    else this.#disconnect();
    this.#step = level.step;
  }

  /** Stores the image of the current recorded state. Not possible inside push(), which has open pages. */
  snapshot(): void {
    if (!this.#step || this.#step.hasImage) return;
    this.#step.setImage(this.#connect().serialize());
  }

  [Symbol.dispose](): void {
    this.#disconnect();
  }

  #query(sql: string, params: readonly NodeSqlite.SQLInputValue[]): Execution<Row> {
    if (!this.#step || params.length > 0) {
      return this.#unrecorded((connection) => connection.query(sql, params));
    }
    const known = this.#step.children.get(sql);
    if (known && !this.#connection) {
      this.#step = known;
      return replay(known.outcome);
    }
    const connection = this.#connect();
    const outcome = record(() => connection.query(sql, []));
    this.#step = known ?? this.#step.append(sql, outcome);
    return replay(outcome);
  }

  #unrecorded<T extends { readonly changes: number }>(work: (connection: Connection) => T): T {
    const connection = this.#connect();
    this.#leaveHistory();
    const result = work(connection);
    if (result.changes > 0) this.#onWrite();
    return result;
  }

  #leaveHistory(): void {
    if (this.#step && !this.#isCounted && this.#step.depth >= WORTH_AN_IMAGE) {
      this.#isCounted = true;
      this.#step.uses++;
    }
    this.#step = null;
  }

  /** Makes the recorded state real: the nearest image, then the statements after it. */
  #connect(): Connection {
    if (this.#connection) return this.#connection;
    const pending: string[] = [];
    let base = this.#step;
    while (base?.parent && !base.hasImage) {
      pending.unshift(base.sql);
      base = base.parent;
    }
    const connection = new Connection(base?.image ?? undefined);
    this.#connection = connection;
    for (const sql of pending) record(() => connection.query(sql, []));
    if (pending.length >= WORTH_AN_IMAGE) this.#step?.setImage(connection.serialize());
    return connection;
  }

  #disconnect(): void {
    this.#connection?.[Symbol.dispose]();
    this.#connection = null;
  }
}

function record(work: () => Execution<Row>): Outcome {
  try {
    return { ok: true, execution: work() };
  } catch (error) {
    if (error instanceof SqlError) return { ok: false, message: error.message };
    throw error;
  }
}

/** Copies the rows, because the caller may change them and the record is shared. */
function replay(outcome: Outcome): Execution<Row> {
  if (!outcome.ok) throw new SqlError(outcome.message);
  const { execution } = outcome;
  return { ...execution, rows: execution.rows.map((row) => ({ ...row })) };
}

function reportD1Errors<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (!(error instanceof SqlError)) throw error;
    throw new Error(`D1_ERROR: ${error.message}`, { cause: new Error(error.message) });
  }
}

const toResult = ({ rows, changes, lastRowId }: Execution<Row>): D1Result => ({
  success: true,
  results: rows,
  meta: {
    served_by: "ffci",
    duration: 0,
    changes,
    last_row_id: lastRowId,
    changed_db: changes > 0,
    size_after: 0,
    rows_read: rows.length,
    rows_written: changes,
  },
});
