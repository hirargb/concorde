// D1 on node:sqlite, in process. Follows miniflare's database.worker.ts: one transaction per batch, meta.changes from
// total_changes(), blobs come back as number arrays. push/pop give the storage isolation of vitest-pool-workers.
import { DatabaseSync } from 'node:sqlite';

const MAX_VARIABLES = 100; // D1's limit on bound parameters per query
const CODES = { 1: 'SQLITE_ERROR', 5: 'SQLITE_BUSY', 9: 'SQLITE_INTERRUPT', 18: 'SQLITE_TOOBIG', 19: 'SQLITE_CONSTRAINT', 20: 'SQLITE_MISMATCH', 23: 'SQLITE_AUTH', 25: 'SQLITE_RANGE' };
const TOKENS = /'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?\*\/|\?(\d*)/g;
const FORBIDDEN = /^\s*(?:begin|commit|end|rollback|savepoint|release|attach|detach|vacuum)\b/i;

export function countParams(sql) {
  let max = 0;
  for (const m of sql.matchAll(TOKENS)) if (m[1] !== undefined) max = m[1] ? Math.max(max, Number(m[1])) : max + 1;
  return max;
}
const blank = sql => !sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, '').replace(/[;\s]+/g, '');

function d1Error(cause) {
  const code = CODES[cause?.errcode & 0xff];
  const message = code ? `${cause.message}: ${code}` : String(cause?.message ?? cause);
  return new Error(`D1_ERROR: ${message}`, { cause: new Error(message) });
}

function toParam(value) {
  if (value === null || typeof value === 'number' || typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
  if (Array.isArray(value)) return new Uint8Array(value);
  throw new Error(`D1_TYPE_ERROR: Type '${typeof value}' not supported for value '${value}'`);
}
const fromCell = v => (typeof v === 'bigint' ? Number(v) : v !== null && typeof v === 'object' ? Array.from(v) : v);

class Statement {
  #db; #sql; #params;
  constructor(db, sql, params = []) { this.#db = db; this.#sql = sql; this.#params = params; }
  bind(...values) { return new Statement(this.#db, this.#sql, values.map(toParam)); }
  _run() { return this.#db._query(this.#sql, this.#params, false); }
  _step() { return this.#db._direct(this.#sql, this.#params); }
  async all() { return this.#db._guard(() => this._run()); }
  async run() { return this.#db._guard(() => this._run()); }
  async first(column) {
    const row = this.#db._guard(() => this._run()).results[0];
    if (!row) return null;
    if (column === undefined) return row;
    if (!(column in row)) throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`);
    return row[column];
  }
  async raw(options) {
    const { results, columns } = this.#db._guard(() => this.#db._query(this.#sql, this.#params, true));
    return options?.columnNames ? [columns, ...results] : results;
  }
}

// Most test files apply the same migrations. The first file records each parameterless statement and its result as a path
// in this tree; the next file that sends the same statements walks the path and then loads the database image at its end.
// A statement that is not on the path continues on a real database, so the state is always what the statements produce.
const root = () => ({ children: new Map(), parent: null, op: null, outcome: null, image: null, depth: 0, uses: 0 });
const child = (parent, op, outcome) => ({ children: new Map(), parent, op, outcome, image: null, depth: parent.depth + 1, uses: 0 });
let history = root();
const REPLAY_LIMIT = 20, IMAGE_EVERY = 100;
export const forgetHistory = () => { history = root(); };
const copy = o => ({ ...o, results: o.results.map(r => (Array.isArray(r) ? [...r] : { ...r })), meta: { ...o.meta } });

/** Replays a statement list that an earlier run used, and returns the recorded steps and images for the other processes. */
export function prime(path) {
  const db = new D1();
  for (const sql of path) try { db._guard(() => db._query(sql, [], false)); } catch { /* recorded */ }
  db._image(); db.close();
  const steps = [], images = new Map();
  let at = history;
  for (const sql of path) {
    at = at.children.get(sql);
    const e = at.outcome.error;
    steps.push({ sql, outcome: e ? { failed: { message: e.message, errcode: e.errcode, code: e.code } } : at.outcome });
    if (at.image) images.set(steps.length, at.image);
  }
  return { steps, images };
}
/** Adds steps recorded by another process of this run. load(depth) reads the image of that step when it is first needed. */
export function adopt(steps, depths, load) {
  let at = history;
  steps.forEach(({ sql, outcome }, i) => {
    let step = at.children.get(sql);
    if (!step) {
      const { failed } = outcome;
      at.children.set(sql, step = child(at, sql, failed ? { error: Object.assign(new Error(failed.message), { errcode: failed.errcode, code: failed.code }) } : outcome));
    }
    if (!step.image && depths.includes(i + 1)) Object.defineProperty(step, 'image', { configurable: true, get() { const image = load(i + 1); Object.defineProperty(step, 'image', { value: image, writable: true }); return image; }, set(image) { Object.defineProperty(step, 'image', { value: image, writable: true }); } });
    at = step;
  });
}
/** The long statement lists that databases of this process started from, with how many did. */
export function usedPaths() {
  const out = [];
  const visit = n => { if (n.uses) { const path = []; for (let x = n; x.parent; x = x.parent) path.unshift(x.op); out.push({ uses: n.uses, path }); } for (const c of n.children.values()) visit(c); };
  visit(history);
  return out;
}

let afterWrite = () => {};
export const onWrite = fn => { afterWrite = fn; };

export class D1 {
  #db = null; #changes = null; #plans = new Map();
  #node = history;  // position in the tree while the state is only recorded statements, else null
  #stack = [];
  #counted = false;

  prepare(sql) { return new Statement(this, String(sql)); }
  async batch(statements) { return this._guard(() => { this.#live(); this.#leave(); const out = this.#atomic(() => statements.map(s => s._step())); if (out.some(r => r.meta.changes)) afterWrite(); return out; }); }
  async exec(text) {
    const lines = String(text).trim().split('\n').filter(l => l.trim());
    for (const line of lines) this._guard(() => this._query(line, [], false));
    return { count: lines.length, duration: 0 };
  }
  withSession() { return Object.assign(Object.create(this), { getBookmark: () => null, prepare: s => this.prepare(s), batch: s => this.batch(s), exec: s => this.exec(s) }); }

  /** Storage isolation: everything written after push() is undone by the matching pop(). */
  push(forTest) {
    if (forTest) this.#live();
    this.#stack.push({ node: this.#node, live: this.#db !== null });
    if (this.#db) this.#db.exec(`SAVEPOINT iso_${this.#stack.length}`);
    if (forTest) this.#leave();
  }
  pop() {
    const name = `iso_${this.#stack.length}`, { node, live } = this.#stack.pop();
    if (live) this.#db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`); else this.#drop();
    this.#node = node;
  }
  close() { this.#drop(); }
  _image() { if (this.#node.image) return; this.#live(); this.#node.image ??= this.#db.serialize(); }
  #drop() { this.#plans.clear(); this.#changes = null; this.#db?.close(); this.#db = null; }

  /** From here on the state depends on more than recorded statements. */
  #leave() {
    if (this.#node && !this.#counted && this.#node.depth >= REPLAY_LIMIT) { this.#counted = true; this.#node.uses++; }
    this.#node = null;
  }
  /** Makes the recorded state real: nearest image, then the remaining statements. */
  #live() {
    if (this.#db) return;
    // D1 reads a double-quoted name that is no column as a string. Tests on a partly migrated database depend on it.
    this.#db = new DatabaseSync(':memory:', { enableDoubleQuotedStringLiterals: true });
    const replay = [];
    let from = this.#node;
    while (from.parent && !from.image) { replay.unshift(from); from = from.parent; }
    if (from.image) { this.#db.deserialize(from.image); this.#db.exec('PRAGMA foreign_keys=ON'); }
    this.#changes = this.#db.prepare('SELECT total_changes() AS n, last_insert_rowid() AS id');
    for (const step of replay) try { this.#execute(step.op, [], false); } catch { /* the recorded outcome is this error */ }
    if (replay.length >= REPLAY_LIMIT) this.#node.image = this.#db.serialize();
  }
  _query(sql, params, raw) {
    const at = this.#node;
    if (!at || params.length || raw) { this.#live(); this.#leave(); const out = this.#execute(sql, params, raw); if (out.meta.changes) afterWrite(); return out; }
    let step = at.children.get(sql);
    if (step && !this.#db) { this.#node = step; if (step.outcome.error) throw step.outcome.error; return copy(step.outcome); }
    this.#live();
    let outcome;
    try { outcome = this.#execute(sql, params, raw); } catch (error) { outcome = { error }; }
    const fresh = !step;
    if (fresh) at.children.set(sql, step = child(at, sql, outcome.error ? outcome : copy(outcome)));
    this.#node = step;
    // An image inside a savepoint would hold uncommitted pages, so images on the way are taken only outside of one.
    if (fresh && !this.#stack.length && step.depth % IMAGE_EVERY === 0) step.image = this.#db.serialize();
    if (outcome.error) throw outcome.error;
    return outcome;
  }

  _guard(fn) { try { return fn(); } catch (e) { throw /^D1_/.test(e?.message) ? e : d1Error(e); } }
  _direct(sql, params) { return this.#execute(sql, params, false); }
  #atomic(fn) {
    this.#db.exec('SAVEPOINT txn');
    try { const out = fn(); this.#db.exec('RELEASE txn'); return out; }
    catch (e) { this.#db.exec('ROLLBACK TO txn; RELEASE txn'); throw e; }
  }
  // node:sqlite compiles only the first statement of a text. sourceSQL is exactly that statement, so the rest is the tail.
  #plan(sql) {
    let plan = this.#plans.get(sql);
    if (plan) return plan;
    if (blank(sql)) throw new Error('No SQL statements detected.');
    if (FORBIDDEN.test(sql)) throw new Error('not authorized: SQLITE_AUTH');
    const stmt = this.#db.prepare(sql);
    const tail = sql.slice(stmt.sourceSQL.length);
    plan = { stmt, tail: blank(tail) ? null : tail, params: countParams(stmt.sourceSQL) };
    if (plan.params > MAX_VARIABLES) throw new Error('too many SQL variables: SQLITE_ERROR');
    this.#plans.set(sql, plan);
    return plan;
  }
  #execute(sql, params, raw) {
    const plan = this.#plan(sql);
    if (plan.tail) return this.#atomic(() => { this.#exec(plan, [], raw); return this.#execute(plan.tail, params, raw); });
    return this.#exec(plan, params, raw);
  }
  #exec({ stmt, params: expected }, params, raw) {
    if (params.length !== expected) throw new Error('Wrong number of parameter bindings for SQL query.');
    const before = this.#changes.get();
    let rows;
    try { rows = stmt.all(...params); }
    catch (e) {
      if (e.code !== 'ERR_OUT_OF_RANGE' || !/^\s*(select|with)\b/i.test(stmt.sourceSQL)) throw e;
      stmt.setReadBigInts(true);
      try { rows = stmt.all(...params); } finally { stmt.setReadBigInts(false); }
    }
    const after = this.#changes.get(), changes = after.n - before.n;
    let columns, results;
    if (raw) { columns = stmt.columns().map(c => c.name); results = rows.map(r => columns.map(c => fromCell(r[c]))); }
    else results = rows.map(r => { const o = {}; for (const k in r) o[k] = fromCell(r[k]); return o; });
    return { success: true, results, columns, meta: { served_by: 'ffci', duration: 0, changes, last_row_id: after.id, changed_db: changes !== 0 || after.id !== before.id, size_after: 0, rows_read: rows.length, rows_written: changes } };
  }
}
