import type * as NodeSqlite from "node:sqlite";

/** D1 refuses a query with more bound parameters than this. */
export const MAX_BOUND_PARAMETERS = 100;

export type Cell = null | number | string | number[] | ArrayBuffer;
export type Row = Record<string, Cell>;

const LITERALS_AND_PARAMETERS =
  /'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\/|\?(\d*)/g;
const COMMENTS = /--[^\n]*|\/\*[\s\S]*?\*\//g;
const TRANSACTION_CONTROL =
  /^\s*(?:begin|commit|end|rollback|savepoint|release|attach|detach|vacuum)\b/i;

export function countParameters(sql: string): number {
  let count = 0;
  for (const [, position] of sql.matchAll(LITERALS_AND_PARAMETERS)) {
    if (position === undefined) continue;
    count = position === "" ? count + 1 : Math.max(count, Number(position));
  }
  return count;
}

export const isBlank = (sql: string) => /^[;\s]*$/.test(sql.replace(COMMENTS, ""));

/** D1 owns the transaction, so it does not let a query control one. */
export const isForbidden = (sql: string) => TRANSACTION_CONTROL.test(sql);

export function toBoundValue(value: unknown): NodeSqlite.SQLInputValue {
  if (value === null || typeof value === "number" || typeof value === "string") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  if (Array.isArray(value)) return new Uint8Array(value);
  throw new Error(
    `D1_TYPE_ERROR: Type '${typeof value}' not supported for value '${String(value)}'`,
  );
}

export type ToCell = (value: NodeSqlite.SQLOutputValue) => Cell;

/** D1 sends rows as JSON: a blob arrives as a number array, and a large integer loses precision. */
export const toJsonCell: ToCell = (value) =>
  value instanceof Uint8Array ? Array.from(value) : toCell(value);

export const toCell: ToCell = (value) => {
  if (typeof value === "bigint") return Number(value);
  return value instanceof Uint8Array ? new Uint8Array(value).buffer : value;
};
