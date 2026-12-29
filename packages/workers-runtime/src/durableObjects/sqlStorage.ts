import type * as NodeSqlite from "node:sqlite";

import { type Connection, SqlError } from "../d1/connection.ts";
import type { Cell } from "../d1/sql.ts";

const TRANSACTION = /^\s*(?:begin|savepoint)\b/i;
const NO_TRANSACTION =
  "To execute a transaction, please use the state.storage.transaction() or state.storage.transactionSync() APIs instead of the SQL BEGIN TRANSACTION or SAVEPOINT statements. The JavaScript API is safer because it will automatically roll back on exceptions, and because it interacts correctly with Durable Objects' automatic atomic write coalescing.";
const PAGE_BYTES = 4_096;

type SqlRow = Record<string, Cell>;

/** The rows of one query. Reading them moves the cursor, as in the original. */
export class Cursor implements IterableIterator<SqlRow> {
  readonly columnNames: readonly string[];
  readonly rowsWritten: number;
  readonly #rows: readonly Cell[][];
  #position = 0;

  constructor(columnNames: readonly string[], rows: Cell[][], rowsWritten: number) {
    this.columnNames = columnNames;
    this.#rows = rows;
    this.rowsWritten = rowsWritten;
  }

  get rowsRead(): number {
    return this.#rows.length;
  }

  next(): IteratorResult<SqlRow, undefined> {
    const row = this.#rows[this.#position++];
    // The original leaves out the value, and a strict comparison sees that.
    if (!row) return { done: true } as IteratorReturnResult<undefined>;
    return { done: false, value: this.#toObject(row) };
  }

  [Symbol.iterator](): this {
    return this;
  }

  toArray(): SqlRow[] {
    return [...this];
  }

  one(): SqlRow {
    const [row, ...more] = this.toArray();
    if (row && more.length === 0) return row;
    const got = row ? "multiple results" : "no results";
    throw new Error(`Expected exactly one result from SQL query, but got ${got}.`);
  }

  *raw(): IterableIterator<Cell[]> {
    for (let row = this.#rows[this.#position++]; row; row = this.#rows[this.#position++]) yield row;
  }

  #toObject(row: readonly Cell[]): SqlRow {
    return Object.fromEntries(this.columnNames.map((name, index) => [name, row[index] ?? null]));
  }
}

/** The SQL interface of a Durable Object. */
export class SqlStorage {
  readonly #connect: () => Connection;

  constructor(connect: () => Connection) {
    this.#connect = connect;
  }

  exec(sql: string, ...params: readonly unknown[]): Cursor {
    const text = String(sql);
    if (TRANSACTION.test(text)) throw new Error(NO_TRANSACTION);
    const connection = this.#connect();
    try {
      const { rows, changes } = connection.queryArrays(text, params.map(toBoundValue));
      return new Cursor(connection.columnNames(text), rows, changes);
    } catch (error) {
      if (error instanceof SqlError) throw new Error(error.message, { cause: error });
      throw error;
    }
  }

  get databaseSize(): number {
    const [row] = this.#connect().queryArrays("PRAGMA page_count", []).rows;
    // The first page exists from the start.
    return Math.max(1, Number(row?.[0])) * PAGE_BYTES;
  }
}

function toBoundValue(value: unknown): NodeSqlite.SQLInputValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return value;
  if (typeof value === "bigint") {
    throw new TypeError("Cannot convert a BigInt value to a number");
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  return String(value);
}
