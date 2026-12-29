import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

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

NodeTest.describe("queries", () => {
  NodeTest.test("run, first, all and raw return the shapes of D1", async () => {
    const database = await createDatabase();
    const { success, meta } = await database
      .prepare("INSERT INTO t0 (v) VALUES (?), (?)")
      .bind("a", "b")
      .run();
    NodeAssert.equal(success, true);
    NodeAssert.equal(meta.changes, 2);
    NodeAssert.equal(meta.last_row_id, 2);

    const byId = database.prepare("SELECT * FROM t0 WHERE id = ?");
    NodeAssert.deepEqual(await byId.bind(1).first(), { id: 1, v: "a" });
    NodeAssert.equal(await byId.bind(2).first("v"), "b");
    NodeAssert.equal(await byId.bind(9).first(), null);
    await NodeAssert.rejects(byId.bind(1).first("nope"), /D1_COLUMN_NOTFOUND/);
    NodeAssert.deepEqual(
      await database.prepare("SELECT id, v FROM t0").raw({ columnNames: true }),
      [
        ["id", "v"],
        [1, "a"],
        [2, "b"],
      ],
    );
  });

  NodeTest.test(
    "blobs return as number arrays, booleans as numbers, and undefined is refused",
    async () => {
      const statement = new D1Database().prepare("SELECT ? AS blob, ? AS flag");
      NodeAssert.deepEqual(await statement.bind(new Uint8Array([1, 2]), true).first(), {
        blob: [1, 2],
        flag: 1,
      });
      NodeAssert.throws(() => statement.bind(undefined, 1), /Type 'undefined' not supported/);
    },
  );

  NodeTest.test("errors have the text of D1", async () => {
    const database = await createDatabase();
    await insert(database, "a").run();
    await NodeAssert.rejects(insert(database, "a").run(), {
      message: "D1_ERROR: UNIQUE constraint failed: t0.v: SQLITE_CONSTRAINT",
    });
    const tooMany = Array.from({ length: MAX_BOUND_PARAMETERS + 1 }, () => 1);
    const wide = database.prepare(`SELECT ${tooMany.map(() => "?").join()}`).bind(...tooMany);
    await NodeAssert.rejects(wide.all(), /too many SQL variables/);
    for (const [sql, message] of [
      ["SELECT * FROM missing", /D1_ERROR: no such table: missing/],
      ["SELECT ?", /Wrong number of parameter bindings/],
      ["BEGIN", /not authorized/],
    ] as const) {
      await NodeAssert.rejects(database.prepare(sql).run(), message);
    }
  });

  NodeTest.test("a failed batch leaves nothing behind", async () => {
    const database = await createDatabase();
    const missing = database.prepare("INSERT INTO nope VALUES (1)");
    await NodeAssert.rejects(database.batch([insert(database, "x"), missing]), /no such table/);
    NodeAssert.deepEqual(await readAll(database, "SELECT * FROM t0"), []);
  });

  NodeTest.test("every statement of one text runs", async () => {
    const database = new D1Database();
    await database.prepare("CREATE TABLE a (x); INSERT INTO a VALUES (1); -- end").run();
    NodeAssert.deepEqual(await readAll(database, "SELECT x FROM a"), [{ x: 1 }]);
  });
});

NodeTest.describe("isolation", () => {
  NodeTest.test("pop undoes a test, and a suite that made the schema", async () => {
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
      NodeAssert.deepEqual(await readAll(database, "SELECT * FROM t0"), []);
      database.pop();
      database.pop();
      database.push("test");
      await NodeAssert.rejects(database.prepare("SELECT * FROM t0").all(), /no such table/);
      database.pop();
      database.pop();
    }
  });
});

NodeTest.describe("history", () => {
  const SEED = "INSERT INTO t0 (v) VALUES ('seed')";
  const DUMP = "SELECT type, name, sql FROM sqlite_schema ORDER BY name";

  NodeTest.test(
    "a restored state equals the replayed one and has no data of another file",
    async () => {
      const history = new History();
      const first = await createDatabase(history);
      await first.prepare(SEED).run();
      await insert(first, "private").run();
      const second = await createDatabase(history);
      await second.prepare(SEED).run();
      NodeAssert.deepEqual(await readAll(second, "SELECT v FROM t0"), [{ v: "seed" }]);
      NodeAssert.deepEqual(await readAll(second, DUMP), await readAll(first, DUMP));
    },
  );

  NodeTest.test(
    "a database that is already real runs a statement that another one recorded",
    async () => {
      const history = new History();
      const first = await createDatabase(history);
      const second = await createDatabase(history);
      await second.prepare(SEED).run();
      await first.prepare(SEED).run();
      NodeAssert.deepEqual(await readAll(first, "SELECT v FROM t0"), [{ v: "seed" }]);
    },
  );

  NodeTest.test("a changed migration never gets the state of the old one", async () => {
    const history = new History();
    await insert(await createDatabase(history), "a").run();
    const changed = new D1Database({ history });
    await applyAll(changed, SCHEMA.with(-1, "CREATE TABLE t29 (other TEXT)"));
    await changed.prepare("INSERT INTO t29 (other) VALUES (?)").bind("x").run();
    NodeAssert.deepEqual(await readAll(changed, "SELECT * FROM t29"), [{ other: "x" }]);
  });

  NodeTest.test("foreign keys are enforced, also after a restore", async () => {
    const history = new History();
    for (let round = 0; round < 2; round++) {
      const database = await createDatabase(history);
      await database.prepare("CREATE TABLE child (parent INTEGER REFERENCES t0 (id))").run();
      const orphan = database.prepare("INSERT INTO child VALUES (?)").bind(7);
      await NodeAssert.rejects(orphan.run(), /FOREIGN KEY constraint failed/);
    }
  });

  NodeTest.test("a recorded error is thrown again", async () => {
    const history = new History();
    for (let round = 0; round < 2; round++) {
      const database = await createDatabase(history);
      await NodeAssert.rejects(applyAll(database, SCHEMA.slice(0, 1)), /table t0 already exists/);
    }
  });

  NodeTest.test("a caller cannot change a recorded result for the next one", async () => {
    const history = new History();
    for (let round = 0; round < 2; round++) {
      const [row] = await readAll(await createDatabase(history), "SELECT 1 AS a");
      NodeAssert.deepEqual(row, { a: 1 });
      if (row) row["a"] = 99;
    }
  });

  NodeTest.test("a state from another process gives the same data and errors", async (t) => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ffci-state-"));
    t.after(() => NodeFS.rmSync(directory, { recursive: true }));
    const statements = [...SCHEMA, ...SCHEMA.slice(0, 1), SEED];

    const recorded = new History();
    const original = new D1Database({ history: recorded });
    for (const sql of statements)
      await original
        .prepare(sql)
        .run()
        .catch(() => {});
    await insert(original, "private").run();
    NodeAssert.deepEqual(recorded.usedPaths(), [{ statements, uses: 1 }]);

    const state = await prepareState(new History(), directory, 0, statements);
    const adopted = new History();
    adoptState(adopted, directory, state);
    for (let round = 0; round < 2; round++) {
      const database = await createDatabase(adopted);
      await NodeAssert.rejects(applyAll(database, SCHEMA.slice(0, 1)), /table t0 already exists/);
      await database.prepare(SEED).run();
      NodeAssert.deepEqual(await readAll(database, "SELECT * FROM t0"), [{ id: 1, v: "seed" }]);
      await insert(database, "mine").run();
    }
  });
});
