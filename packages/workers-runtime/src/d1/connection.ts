import * as NodeSqlite from "node:sqlite";

import {
  type Cell,
  countParameters,
  isBlank,
  isForbidden,
  MAX_BOUND_PARAMETERS,
  type Row,
  type ToCell,
  toJsonCell,
} from "./sql.ts";

const RESULT_CODES: Readonly<Record<number, string>> = {
  1: "SQLITE_ERROR",
  5: "SQLITE_BUSY",
  9: "SQLITE_INTERRUPT",
  18: "SQLITE_TOOBIG",
  19: "SQLITE_CONSTRAINT",
  20: "SQLITE_MISMATCH",
  23: "SQLITE_AUTH",
  25: "SQLITE_RANGE",
};

/** A query that the database refused. The message has the text and the code that D1 reports. */
export class SqlError extends Error {
  override readonly name = "SqlError";
}

export interface Execution<T> {
  readonly rows: T[];
  readonly changes: number;
  readonly lastRowId: number;
}

interface Plan {
  readonly statement: NodeSqlite.StatementSync;
  readonly parameterCount: number;
  /** The statements after the first one, when the text has several. */
  readonly rest: string | null;
}

type RowReader<T> = (
  statement: NodeSqlite.StatementSync,
  params: readonly NodeSqlite.SQLInputValue[],
  toCell: ToCell,
) => T[];

const readObjects: RowReader<Row> = (statement, params, toCell) =>
  statement.all(...params).map((row) => {
    const cells: Row = {};
    for (const column in row) cells[column] = toCell(row[column] ?? null);
    return cells;
  });

const readArrays: RowReader<Cell[]> = (statement, params, toCell) => {
  // Arrays keep both values when a join returns two columns with one name.
  statement.setReturnArrays(true);
  try {
    const rows: unknown = statement.all(...params);
    return (rows as Parameters<typeof toCell>[0][][]).map((row) => row.map(toCell));
  } finally {
    statement.setReturnArrays(false);
  }
};

const errorCode = (error: unknown, key: "code" | "errcode"): unknown =>
  error instanceof Error ? Reflect.get(error, key) : undefined;

function toSqlError(cause: unknown): SqlError {
  if (cause instanceof SqlError) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  const extendedCode = errorCode(cause, "errcode");
  const code = typeof extendedCode === "number" ? RESULT_CODES[extendedCode & 0xff] : undefined;
  return new SqlError(code ? `${message}: ${code}` : message, { cause });
}

/** One in-memory SQLite database that behaves like the ones behind D1 and Durable Objects. */
export class Connection implements Disposable {
  // D1 reads a double-quoted name that is no column as a string, and node:sqlite does not by default.
  readonly #database = new NodeSqlite.DatabaseSync(":memory:", {
    enableDoubleQuotedStringLiterals: true,
  });
  readonly #plans = new Map<string, Plan>();
  readonly #counters: NodeSqlite.StatementSync;

  readonly #toCell: ToCell;

  constructor(image?: Uint8Array, toCell: ToCell = toJsonCell) {
    this.#toCell = toCell;
    if (image) {
      this.#database.deserialize(image);
      this.#database.exec("PRAGMA foreign_keys=ON");
    }
    this.#counters = this.#database.prepare(
      "SELECT total_changes() AS changes, last_insert_rowid() AS lastRowId",
    );
  }

  query(sql: string, params: readonly NodeSqlite.SQLInputValue[]): Execution<Row> {
    return this.#guard(() => this.#execute(sql, params, readObjects));
  }

  queryArrays(sql: string, params: readonly NodeSqlite.SQLInputValue[]): Execution<Cell[]> {
    return this.#guard(() => this.#execute(sql, params, readArrays));
  }

  columnNames(sql: string): string[] {
    return this.#guard(() => {
      const { statement, rest } = this.#plan(sql);
      return rest ? this.columnNames(rest) : statement.columns().map((column) => column.name);
    });
  }

  atomically<T>(work: () => T): T {
    this.savepoint("txn");
    try {
      const result = work();
      this.#database.exec("RELEASE txn");
      return result;
    } catch (error) {
      this.rollback("txn");
      throw error;
    }
  }

  savepoint(name: string): void {
    this.#database.exec(`SAVEPOINT ${name}`);
  }

  rollback(name: string): void {
    this.#database.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
  }

  release(name: string): void {
    this.#database.exec(`RELEASE ${name}`);
  }

  serialize(): Uint8Array {
    return this.#database.serialize();
  }

  [Symbol.dispose](): void {
    this.#plans.clear();
    this.#database.close();
  }

  #guard<T>(work: () => T): T {
    try {
      return work();
    } catch (error) {
      throw toSqlError(error);
    }
  }

  #execute<T>(
    sql: string,
    params: readonly NodeSqlite.SQLInputValue[],
    read: RowReader<T>,
  ): Execution<T> {
    const plan = this.#plan(sql);
    const { rest } = plan;
    if (rest === null) return this.#run(plan, params, read);
    return this.atomically(() => {
      this.#run(plan, [], read);
      return this.#execute(rest, params, read);
    });
  }

  #run<T>(
    plan: Plan,
    params: readonly NodeSqlite.SQLInputValue[],
    read: RowReader<T>,
  ): Execution<T> {
    if (params.length !== plan.parameterCount) {
      throw new SqlError("Wrong number of parameter bindings for SQL query.");
    }
    const before = this.#readCounters();
    const rows = readWithLargeIntegers(plan.statement, params, (statement, values) =>
      read(statement, values, this.#toCell),
    );
    const after = this.#readCounters();
    return { rows, changes: after.changes - before.changes, lastRowId: after.lastRowId };
  }

  #readCounters() {
    const row = this.#counters.get();
    return { changes: Number(row?.["changes"]), lastRowId: Number(row?.["lastRowId"]) };
  }

  #plan(sql: string): Plan {
    const known = this.#plans.get(sql);
    if (known) return known;
    if (isBlank(sql)) throw new SqlError("No SQL statements detected.");
    if (isForbidden(sql)) throw new SqlError("not authorized: SQLITE_AUTH");

    // SQLite compiles only the first statement. sourceSQL is exactly that part of the text.
    const statement = this.#database.prepare(sql);
    const rest = sql.slice(statement.sourceSQL.length);
    const parameterCount = countParameters(statement.sourceSQL);
    if (parameterCount > MAX_BOUND_PARAMETERS) {
      throw new SqlError("too many SQL variables: SQLITE_ERROR");
    }
    const plan = { statement, parameterCount, rest: isBlank(rest) ? null : rest };
    this.#plans.set(sql, plan);
    return plan;
  }
}

/** node:sqlite refuses integers above 2^53. D1 rounds them, so a read is repeated with BigInt. */
function readWithLargeIntegers<T>(
  statement: NodeSqlite.StatementSync,
  params: readonly NodeSqlite.SQLInputValue[],
  read: (statement: NodeSqlite.StatementSync, params: readonly NodeSqlite.SQLInputValue[]) => T[],
): T[] {
  try {
    return read(statement, params);
  } catch (error) {
    const isRead = /^\s*(?:select|with)\b/i.test(statement.sourceSQL);
    if (errorCode(error, "code") !== "ERR_OUT_OF_RANGE" || !isRead) throw error;
    statement.setReadBigInts(true);
    try {
      return read(statement, params);
    } finally {
      statement.setReadBigInts(false);
    }
  }
}
