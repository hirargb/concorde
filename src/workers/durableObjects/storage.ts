import { serialize } from "node:v8";

import { Connection } from "../../d1/connection.ts";
import { toCell } from "../../d1/sql.ts";
import { SqlStorage } from "./sqlStorage.ts";

const NO_SQL =
  "SQL is not enabled for this Durable Object class. To enable it, change `new_classes` to `new_sqlite_classes` within the 'migrations' field in your wrangler.jsonc or wrangler.toml file. If using workerd directly,set `enableSql = true` in your workerd config for the class. Note that this change cannot be made after the class is already deployed to production.";
/** The table where a real object keeps its keys. It counts for the size of the database. */
const KEY_TABLE =
  "CREATE TABLE IF NOT EXISTS _cf_KV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID";

/** SQLite, as Cloudflare builds it, does not store more in one cell. */
const MAX_VALUE_BYTES = 2 * 1_024 * 1_024;

interface ListOptions {
  readonly start?: string;
  readonly startAfter?: string;
  readonly end?: string;
  readonly prefix?: string;
  readonly reverse?: boolean;
  readonly limit?: number;
}

interface Level {
  readonly savepoint: string;
  readonly values: ReadonlyMap<string, unknown>;
  readonly alarm: number | null;
  readonly connection: Connection | null;
}

export interface StorageOptions {
  readonly hasSql: boolean;
  /** Called when the time of the alarm changes. */
  readonly onAlarm: (time: number | null) => void;
}

/** The data of one object. It outlives the instance, and each value is a copy. */
export class ObjectData {
  readonly #options: StorageOptions;
  readonly #levels: Level[] = [];
  values = new Map<string, unknown>();
  #alarm: number | null = null;
  #connection: Connection | null = null;
  #savepoints = 0;

  constructor(options: StorageOptions) {
    this.#options = options;
  }

  get hasSql(): boolean {
    return this.#options.hasSql;
  }

  get alarm(): number | null {
    return this.#alarm;
  }

  set alarm(time: number | null) {
    this.#alarm = time;
    this.#options.onAlarm(time);
  }

  readonly connect = (): Connection => {
    if (!this.#options.hasSql) throw new Error(NO_SQL);
    this.#connection ??= new Connection(undefined, toCell);
    if (this.values.size > 0) this.#connection.query(KEY_TABLE, []);
    return this.#connection;
  };

  push(): void {
    const savepoint = `level_${++this.#savepoints}`;
    this.#connection?.savepoint(savepoint);
    this.#levels.push({
      savepoint,
      values: new Map(this.values),
      alarm: this.#alarm,
      connection: this.#connection,
    });
  }

  /** Forgets the changes since push(). */
  undo(): void {
    const level = this.#take();
    this.values = new Map(level.values);
    if (this.#connection !== level.connection) this.#disconnect();
    this.#connection = level.connection;
    this.#connection?.rollback(level.savepoint);
    if (this.#alarm !== level.alarm) this.alarm = level.alarm;
  }

  /** Keeps the changes since push(). */
  keep(): void {
    const { connection, savepoint } = this.#take();
    if (connection && connection === this.#connection) connection.release(savepoint);
  }

  clear(): void {
    this.values.clear();
    this.#disconnect();
  }

  [Symbol.dispose](): void {
    this.#levels.length = 0;
    this.clear();
  }

  /** An open level may still need the old database. */
  #disconnect(): void {
    const isNeeded = this.#levels.some(({ connection }) => connection === this.#connection);
    if (!isNeeded) this.#connection?.[Symbol.dispose]();
    this.#connection = null;
  }

  #take(): Level {
    const level = this.#levels.pop();
    if (!level) throw new Error("the storage has no open level");
    return level;
  }
}

/** The reads and writes that `storage`, `storage.kv` and a transaction have in common. */
class KeyValues {
  readonly #data: ObjectData;

  constructor(data: ObjectData) {
    this.#data = data;
  }

  get(keys: string | readonly string[]): unknown {
    const { values } = this.#data;
    if (!Array.isArray(keys)) return structuredClone(values.get(String(keys)));
    const found = [...keys].sort().filter((key) => values.has(key));
    return new Map(found.map((key) => [key, structuredClone(values.get(key))]));
  }

  put(key: string | Readonly<Record<string, unknown>>, value?: unknown): void {
    const entries = typeof key === "object" ? Object.entries(key) : [[String(key), value] as const];
    const copies = entries.map(([name, item]) => {
      if (item === undefined) throw new TypeError("put() called with undefined value.");
      const copy: unknown = structuredClone(item);
      if (this.#data.hasSql && serialize(copy).length > MAX_VALUE_BYTES) {
        throw new Error("string or blob too big: SQLITE_TOOBIG");
      }
      return [name, copy] as const;
    });
    for (const [name, copy] of copies) this.#data.values.set(name, copy);
  }

  delete(keys: string | readonly string[]): boolean | number {
    const { values } = this.#data;
    if (!Array.isArray(keys)) return values.delete(String(keys));
    return keys.filter((key) => values.delete(key)).length;
  }

  list(options: ListOptions = {}): Map<string, unknown> {
    const { start, startAfter, end, prefix = "", reverse = false, limit } = options;
    if (limit !== undefined && !(limit > 0)) throw new TypeError("List limit must be positive.");
    if (start !== undefined && startAfter !== undefined) {
      throw new TypeError("list() cannot be called with both start and startAfter values.");
    }
    const names = [...this.#data.values.keys()]
      .filter((name) => name.startsWith(prefix))
      .filter((name) => start === undefined || name >= start)
      .filter((name) => startAfter === undefined || name > startAfter)
      .filter((name) => end === undefined || name < end)
      .sort();
    if (reverse) names.reverse();
    return new Map(
      names.slice(0, limit).map((name) => [name, structuredClone(this.#data.values.get(name))]),
    );
  }
}

/** `storage.kv`: the same data without promises. */
class SyncKvStorage extends KeyValues {}

class DurableObjectTransaction {
  readonly #values: KeyValues;
  isRolledBack = false;

  constructor(data: ObjectData) {
    this.#values = new KeyValues(data);
  }

  async get(keys: string | readonly string[]) {
    return this.#values.get(keys);
  }
  async put(key: string | Readonly<Record<string, unknown>>, value?: unknown) {
    this.#values.put(key, value);
  }
  async delete(keys: string | readonly string[]) {
    return this.#values.delete(keys);
  }
  async list(options?: ListOptions) {
    return this.#values.list(options);
  }
  rollback(): void {
    this.isRolledBack = true;
  }
}

/** `state.storage` of an object. */
export class DurableObjectStorage {
  readonly #data: ObjectData;
  readonly kv: SyncKvStorage;
  readonly sql: SqlStorage;

  constructor(data: ObjectData) {
    this.#data = data;
    this.kv = new SyncKvStorage(data);
    this.sql = new SqlStorage(data.connect);
  }

  async get(keys: string | readonly string[]) {
    return this.kv.get(keys);
  }
  async put(key: string | Readonly<Record<string, unknown>>, value?: unknown) {
    this.kv.put(key, value);
  }
  async delete(keys: string | readonly string[]) {
    return this.kv.delete(keys);
  }
  async list(options?: ListOptions) {
    return this.kv.list(options);
  }

  /** The alarm stays, as in the original. */
  async deleteAll(): Promise<void> {
    this.#data.clear();
  }

  async getAlarm(): Promise<number | null> {
    return this.#data.alarm;
  }

  async setAlarm(time: Date | number): Promise<void> {
    const milliseconds = Number(time);
    if (Number.isNaN(milliseconds)) {
      throw new TypeError("The value cannot be converted because it is not a valid Date.");
    }
    this.#data.alarm = milliseconds;
  }

  async deleteAlarm(): Promise<void> {
    this.#data.alarm = null;
  }

  async sync(): Promise<void> {}

  async transaction<T>(work: (transaction: DurableObjectTransaction) => Promise<T>): Promise<T> {
    const transaction = new DurableObjectTransaction(this.#data);
    this.#data.push();
    let result: T;
    try {
      result = await work(transaction);
    } catch (error) {
      this.#data.undo();
      throw error;
    }
    if (transaction.isRolledBack) this.#data.undo();
    else this.#data.keep();
    return result;
  }

  transactionSync<T>(work: () => T): T {
    this.#data.push();
    try {
      const result = work();
      this.#data.keep();
      return result;
    } catch (error) {
      this.#data.undo();
      throw error;
    }
  }
}
