import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { countParams, D1, forgetHistory, adopt, prime, usedPaths } from '../src/d1.mjs';
import { R2 } from '../src/r2.mjs';

beforeEach(forgetHistory);
const schema = Array.from({ length: 30 }, (_, i) => `CREATE TABLE t${i} (id INTEGER PRIMARY KEY, v TEXT UNIQUE)`);
const migrate = async db => { for (const s of schema) await db.prepare(s).run(); };

test('parameters inside strings, quoted names and comments are not counted', () => {
  assert.equal(countParams(`SELECT ?, '?', "a?", /* ? */ ? -- ?`), 2);
  assert.equal(countParams('SELECT ?1, ?3, ?1'), 3);
});
test('run, first, all and raw return D1 shapes', async () => {
  const db = new D1(); await migrate(db);
  const r = await db.prepare('INSERT INTO t0 (v) VALUES (?),(?)').bind('a', 'b').run();
  assert.equal(r.success, true); assert.equal(r.meta.changes, 2); assert.equal(r.meta.last_row_id, 2);
  assert.deepEqual(await db.prepare('SELECT * FROM t0 WHERE id=?').bind(1).first(), { id: 1, v: 'a' });
  assert.equal(await db.prepare('SELECT v FROM t0 WHERE id=9').first(), null);
  assert.equal(await db.prepare('SELECT v FROM t0 WHERE id=2').first('v'), 'b');
  await assert.rejects(db.prepare('SELECT v FROM t0').first('nope'), /D1_COLUMN_NOTFOUND/);
  assert.deepEqual(await db.prepare('SELECT id, v FROM t0').raw({ columnNames: true }), [['id', 'v'], [1, 'a'], [2, 'b']]);
});
test('values: blobs return as number arrays, booleans as numbers, undefined is refused', async () => {
  const db = new D1();
  assert.deepEqual(await db.prepare('SELECT ? AS a, ? AS b').bind(new Uint8Array([1, 2]), true).first(), { a: [1, 2], b: 1 });
  assert.throws(() => db.prepare('SELECT ?').bind(undefined), /D1_TYPE_ERROR: Type 'undefined' not supported/);
});
test('errors have the D1 text, and a wrong number of values is an error', async () => {
  const db = new D1(); await migrate(db);
  await db.prepare('INSERT INTO t0 (v) VALUES (?)').bind('a').run();
  await assert.rejects(db.prepare('INSERT INTO t0 (v) VALUES (?)').bind('a').run(), { message: 'D1_ERROR: UNIQUE constraint failed: t0.v: SQLITE_CONSTRAINT' });
  await assert.rejects(db.prepare('SELECT * FROM missing').all(), /D1_ERROR: no such table: missing/);
  await assert.rejects(db.prepare('SELECT ?').all(), /Wrong number of parameter bindings/);
  await assert.rejects(db.prepare(`SELECT ${Array(101).fill('?').join()}`).bind(...Array(101).fill(1)).all(), /too many SQL variables/);
  await assert.rejects(db.prepare('BEGIN').run(), /not authorized/);
});
test('a failed batch leaves nothing behind', async () => {
  const db = new D1(); await migrate(db);
  await assert.rejects(db.batch([db.prepare('INSERT INTO t0 (v) VALUES (?)').bind('x'), db.prepare('INSERT INTO nope VALUES (1)')]), /no such table/);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM t0').first('n'), 0);
});
test('several statements in one text all run', async () => {
  const db = new D1();
  await db.prepare("CREATE TABLE a (x); INSERT INTO a VALUES (1); -- end").run();
  assert.equal(await db.prepare('SELECT x FROM a').first('x'), 1);
});
test('foreign keys are enforced, also after a state is restored', async () => {
  for (let i = 0; i < 2; i++) {
    const db = new D1(); await migrate(db);
    await db.prepare('CREATE TABLE child (p INTEGER REFERENCES t0(id))').run();
    await assert.rejects(db.prepare('INSERT INTO child VALUES (?)').bind(7).run(), /FOREIGN KEY constraint failed/);
  }
});
test('push and pop undo a test and a suite, including a suite that made the schema', async () => {
  for (let i = 0; i < 2; i++) {
    const db = new D1();
    db.push(false); db.push(false); await migrate(db);
    db.push(true); await db.prepare('INSERT INTO t0 (v) VALUES (?)').bind('a').run(); db.pop();
    db.push(true); assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM t0').first('n'), 0); db.pop();
    db.pop();
    db.push(true); await assert.rejects(db.prepare('SELECT * FROM t0').all(), /no such table/); db.pop();
    db.pop();
  }
});
test('a restored state equals a replayed state, and one file never sees the data of another', async () => {
  const dump = async db => (await db.prepare('SELECT type, name, sql FROM sqlite_schema ORDER BY name').all()).results;
  const one = new D1(); await migrate(one); await one.prepare("INSERT INTO t0 (v) VALUES ('seed')").run();
  await one.prepare('INSERT INTO t0 (v) VALUES (?)').bind('private').run();
  const two = new D1(); await migrate(two); await two.prepare("INSERT INTO t0 (v) VALUES ('seed')").run();
  assert.deepEqual((await two.prepare('SELECT v FROM t0').all()).results, [{ v: 'seed' }]);
  assert.deepEqual(await dump(two), await dump(one));
});
test('a changed migration never gets the state of the old one', async () => {
  const one = new D1(); await migrate(one); await one.prepare('SELECT ?').bind(1).all();
  const two = new D1(); for (const s of schema.with(-1, 'CREATE TABLE t29 (other TEXT)')) await two.prepare(s).run();
  await two.prepare('INSERT INTO t29 (other) VALUES (?)').bind('x').run();
  await assert.rejects(two.prepare('SELECT v FROM t29 WHERE id=?').bind(1).all(), /no such column/);
});
test('a recorded error is thrown again', async () => {
  for (let i = 0; i < 2; i++) { const db = new D1(); await migrate(db); await assert.rejects(db.prepare(schema[0]).run(), /table t0 already exists/); }
});
test('a caller cannot change a recorded result for others', async () => {
  const one = new D1(); await migrate(one); const r = await one.prepare('SELECT 1 AS a').all(); r.results[0].a = 99;
  const two = new D1(); await migrate(two); assert.equal((await two.prepare('SELECT 1 AS a').all()).results[0].a, 1);
});
test('a state prepared by another process gives the same data, errors and isolation', async () => {
  const list = [...schema, schema[0], "INSERT INTO t0 (v) VALUES ('seed')"];
  const apply = async db => { const errors = []; for (const s of list) await db.prepare(s).run().catch(e => errors.push(e.message)); return errors; };
  const first = new D1(), errors = await apply(first); first.push(true);
  const [{ path, uses }] = usedPaths(); assert.deepEqual(path, list); assert.equal(uses, 1);
  const { steps, images } = prime(path), wire = JSON.parse(JSON.stringify(steps));
  forgetHistory(); let loads = 0;
  adopt(wire, [...images.keys()], d => { loads++; return images.get(d); });
  for (let i = 0; i < 2; i++) {
    const db = new D1(); assert.deepEqual(await apply(db), errors);
    assert.deepEqual((await db.prepare('SELECT * FROM t0').all()).results, [{ id: 1, v: 'seed' }]);
    await db.prepare('INSERT INTO t0 (v) VALUES (?)').bind('mine').run();
  }
  assert.equal(loads, 1);
});
test('R2: put, get, list with pages and delimiter, delete, isolation', async () => {
  const r2 = new R2(); await r2.put('a/1', 'x', { httpMetadata: { contentType: 'text/plain' } }); await r2.put('a/2', new Uint8Array([1])); await r2.put('b', 'y');
  const o = await r2.get('a/1'); assert.equal(o.httpMetadata.contentType, 'text/plain'); assert.equal(await o.text(), 'x');
  assert.deepEqual((await r2.list({ delimiter: '/' })).delimitedPrefixes, ['a/']);
  const page = await r2.list({ limit: 2 }); assert.equal(page.truncated, true);
  assert.deepEqual((await r2.list({ cursor: page.cursor })).objects.map(x => x.key), ['b']);
  r2.push(); await r2.delete(['a/1', 'b']); assert.equal(await r2.get('b'), null); r2.pop(); assert.equal(await (await r2.get('b')).text(), 'y');
});
