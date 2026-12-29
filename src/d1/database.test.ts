import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, test } from "node:test";

import { D1Database } from "./database.ts";
import { History } from "./history.ts";
import { adoptState, prepareState } from "./preparedState.ts";
import { MAX_BOUND_PARAMETERS } from "./sql.ts";

const SCHEMA = Array.from(
  { length: 30 },
  (_, index) => `CREATE TABLE t${index} (id INTEGER PRIMARY KEY, v TEXT UNIQUE)`,
);

async function applyAll(database: D1Database, statements: readonly string[] = SCHEMA) {
  for (const sql of statements) await database.prepare(sql).run();
}

async function createDatabase(history = new History()) {
  const database = new D1Database({ history });
  await applyAll(database);
  return database;
}

const insert = (database: D1Database, value: string) =>
  database.prepare("INSERT INTO t0 (v) VALUES (?)").bind(value);
const readAll = async (database: D1Database, sql: string) =>
  (await database.prepare(sql).all()).results;

describe("queries", () => {
  test("run, first, all and raw return the shapes of D1", async () => {
    const database = await createDatabase();
    const { success, meta } = await database
      .prepare("INSERT INTO t0 (v) VALUES (?), (?)")
      .bind("a", "b")
      .run();
    assert.equal(success, true);
    assert.equal(meta.changes, 2);
    assert.equal(meta.last_row_id, 2);

    const byId = database.prepare("SELECT * FROM t0 WHERE id = ?");
    assert.deepEqual(await byId.bind(1).first(), { id: 1, v: "a" });
    assert.equal(await byId.bind(2).first("v"), "b");
    assert.equal(await byId.bind(9).first(), null);
    await assert.rejects(byId.bind(1).first("nope"), /D1_COLUMN_NOTFOUND/);
    assert.deepEqual(await database.prepare("SELECT id, v FROM t0").raw({ columnNames: true }), [
      ["id", "v"],
      [1, "a"],
      [2, "b"],
    ]);
  });

  test("blobs return as number arrays, booleans as numbers, and undefined is refused", async () => {
    const statement = new D1Database().prepare("SELECT ? AS blob, ? AS flag");
    assert.deepEqual(await statement.bind(new Uint8Array([1, 2]), true).first(), {
      blob: [1, 2],
      flag: 1,
    });
    assert.throws(() => statement.bind(undefined, 1), /Type 'undefined' not supported/);
  });

  test("errors have the text of D1", async () => {
    const database = await createDatabase();
    await insert(database, "a").run();
    await assert.rejects(insert(database, "a").run(), {
      message: "D1_ERROR: UNIQUE constraint failed: t0.v: SQLITE_CONSTRAINT",
    });
    const tooMany = Array.from({ length: MAX_BOUND_PARAMETERS + 1 }, () => 1);
    const wide = database.prepare(`SELECT ${tooMany.map(() => "?").join()}`).bind(...tooMany);
    await assert.rejects(wide.all(), /too many SQL variables/);
    for (const [sql, message] of [
      ["SELECT * FROM missing", /D1_ERROR: no such table: missing/],
      ["SELECT ?", /Wrong number of parameter bindings/],
      ["BEGIN", /not authorized/],
    ] as const) {
      await assert.rejects(database.prepare(sql).run(), message);
    }
  });

  test("a failed batch leaves nothing behind", async () => {
    const database = await createDatabase();
    const missing = database.prepare("INSERT INTO nope VALUES (1)");
    await assert.rejects(database.batch([insert(database, "x"), missing]), /no such table/);
    assert.deepEqual(await readAll(database, "SELECT * FROM t0"), []);
  });

  test("every statement of one text runs", async () => {
    const database = new D1Database();
    await database.prepare("CREATE TABLE a (x); INSERT INTO a VALUES (1); -- end").run();
    assert.deepEqual(await readAll(database, "SELECT x FROM a"), [{ x: 1 }]);
  });
});

describe("isolation", () => {
  test("pop undoes a test, and a suite that made the schema", async () => {
    const history = new History();
    // The second round follows the recorded history, and the first one makes it.
    for (let round = 0; round < 2; round++) {
      const database = new D1Database({ history });
      database.push("suite");
      database.push("suite");
      await applyAll(database);
      database.push("test");
      await insert(database, "a").run();
      database.pop();
      database.push("test");
      assert.deepEqual(await readAll(database, "SELECT * FROM t0"), []);
      database.pop();
      database.pop();
      database.push("test");
      await assert.rejects(database.prepare("SELECT * FROM t0").all(), /no such table/);
      database.pop();
      database.pop();
    }
  });
});

describe("history", () => {
  const SEED = "INSERT INTO t0 (v) VALUES ('seed')";
  const DUMP = "SELECT type, name, sql FROM sqlite_schema ORDER BY name";

  test("a restored state equals the replayed one and has no data of another file", async () => {
    const history = new History();
    const first = await createDatabase(history);
    await first.prepare(SEED).run();
    await insert(first, "private").run();
    const second = await createDatabase(history);
    await second.prepare(SEED).run();
    assert.deepEqual(await readAll(second, "SELECT v FROM t0"), [{ v: "seed" }]);
    assert.deepEqual(await readAll(second, DUMP), await readAll(first, DUMP));
  });

  test("a database that is already real runs a statement that another one recorded", async () => {
    const history = new History();
    const first = await createDatabase(history);
    const second = await createDatabase(history);
    await second.prepare(SEED).run();
    await first.prepare(SEED).run();
    assert.deepEqual(await readAll(first, "SELECT v FROM t0"), [{ v: "seed" }]);
  });

  test("a changed migration never gets the state of the old one", async () => {
    const history = new History();
    await insert(await createDatabase(history), "a").run();
    const changed = new D1Database({ history });
    await applyAll(changed, SCHEMA.with(-1, "CREATE TABLE t29 (other TEXT)"));
    await changed.prepare("INSERT INTO t29 (other) VALUES (?)").bind("x").run();
    assert.deepEqual(await readAll(changed, "SELECT * FROM t29"), [{ other: "x" }]);
  });

  test("foreign keys are enforced, also after a restore", async () => {
    const history = new History();
    for (let round = 0; round < 2; round++) {
      const database = await createDatabase(history);
      await database.prepare("CREATE TABLE child (parent INTEGER REFERENCES t0 (id))").run();
      const orphan = database.prepare("INSERT INTO child VALUES (?)").bind(7);
      await assert.rejects(orphan.run(), /FOREIGN KEY constraint failed/);
    }
  });

  test("a recorded error is thrown again", async () => {
    const history = new History();
    for (let round = 0; round < 2; round++) {
      const database = await createDatabase(history);
      await assert.rejects(applyAll(database, SCHEMA.slice(0, 1)), /table t0 already exists/);
    }
  });

  test("a caller cannot change a recorded result for the next one", async () => {
    const history = new History();
    for (let round = 0; round < 2; round++) {
      const [row] = await readAll(await createDatabase(history), "SELECT 1 AS a");
      assert.deepEqual(row, { a: 1 });
      if (row) row["a"] = 99;
    }
  });

  test("a state from another process gives the same data and errors", async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ffci-state-"));
    t.after(() => fs.rmSync(directory, { recursive: true }));
    const statements = [...SCHEMA, ...SCHEMA.slice(0, 1), SEED];

    const recorded = new History();
    const original = new D1Database({ history: recorded });
    for (const sql of statements)
      await original
        .prepare(sql)
        .run()
        .catch(() => {});
    await insert(original, "private").run();
    assert.deepEqual(recorded.usedPaths(), [{ statements, uses: 1 }]);

    const state = await prepareState(new History(), directory, 0, statements);
    const adopted = new History();
    adoptState(adopted, directory, state);
    for (let round = 0; round < 2; round++) {
      const database = await createDatabase(adopted);
      await assert.rejects(applyAll(database, SCHEMA.slice(0, 1)), /table t0 already exists/);
      await database.prepare(SEED).run();
      assert.deepEqual(await readAll(database, "SELECT * FROM t0"), [{ id: 1, v: "seed" }]);
      await insert(database, "mine").run();
    }
  });
});
