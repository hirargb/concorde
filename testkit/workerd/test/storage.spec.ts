import {
  env as bindings,
  listDurableObjectIds,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { it, vi } from "vitest";

import { compareAnswers, see } from "../observe.ts";

const env = bindings as any;
compareAnswers("storage");

it("fills", async () => {
  await env.ROOM.getByName("one").add(5);
  await env.KV.put("json", "1");
});

it("isolated", async () => {
  await see("ids next test", async () => (await listDurableObjectIds(env.ROOM)).length);
  await see("n next test", () => env.ROOM.getByName("one").add(1));
  await see("created next test", () =>
    runInDurableObject(env.ROOM.getByName("one"), (i: any) => i.created),
  );
  await see("kv next test", () => env.KV.get("json"));
});

it("storage", async () => {
  await see("storage", () => runInDurableObject(env.ROOM.newUniqueId(), () => 1));
  const s = env.ROOM.get(env.ROOM.newUniqueId());
  await runInDurableObject(s, async (_: any, { storage }: any) => {
    await storage.deleteAll();
    await see("s put many", () => storage.put({ a: 1, b: { d: new Date(3) }, "c/1": 1, "c/2": 2 }));
    await see("s get many", () => storage.get(["b", "a", "zz"]));
    await see("s get", () => storage.get("zz"));
    await see("s list", () => storage.list({ prefix: "c/", reverse: true, limit: 1 }));
    await see("s range", () => storage.list({ start: "b", end: "c/2" }));
    await see("s after", () => storage.list({ startAfter: "b" }));
    await see("s copy", async () => {
      const o: any = { x: 1 };
      await storage.put("o", o);
      o.x = 2;
      const r: any = await storage.get("o");
      r.x = 3;
      return storage.get("o");
    });
    await see("s delete", async () => [
      await storage.delete("a"),
      await storage.delete("a"),
      await storage.delete(["b", "zz"]),
    ]);
    await see("s undefined", () => storage.put("u", undefined));
    await see("s symbol", () => storage.put("u", Symbol("x")));
    await see("s fn", () => storage.put("u", () => 1));
    await see("s tx", () =>
      storage.transaction(async (t: any) => {
        await t.put("t", 1);
        return "done";
      }),
    );
    await see("s tx throws", () =>
      storage.transaction(async (t: any) => {
        await t.put("t", 2);
        throw new Error("no");
      }),
    );
    await see("s tx after", () => storage.get("t"));
    await see("s tx rollback", () =>
      storage.transaction(async (t: any) => {
        await t.put("t", 3);
        t.rollback();
      }),
    );
    await see("s tx after rollback", () => storage.get("t"));
    await see("s txsync", () => {
      try {
        storage.transactionSync(() => {
          storage.sql.exec("CREATE TABLE z (a)");
          throw new Error("undo");
        });
      } catch {}
      return storage.sql.exec("SELECT count(*) AS n FROM sqlite_master WHERE name = 'z'").one();
    });
    const { sql } = storage;
    await see("q create", () => {
      const c = sql.exec(
        "CREATE TABLE q (id INTEGER PRIMARY KEY, v TEXT, b BLOB); INSERT INTO q (v) VALUES ('m')",
      );
      return [c.columnNames, c.rowsRead, c.rowsWritten, c.toArray()];
    });
    await see("q insert", () =>
      sql
        .exec("INSERT INTO q (v, b) VALUES (?, ?) RETURNING *", "x", new Uint8Array([1, 2]))
        .toArray(),
    );
    await see("q one", () => sql.exec("SELECT v FROM q WHERE id = ?", 2).one());
    await see("q one none", () => sql.exec("SELECT v FROM q WHERE id = 9").one());
    await see("q one many", () => sql.exec("SELECT v FROM q").one());
    await see("q raw", () => [...sql.exec("SELECT id, v FROM q").raw()]);
    await see("q iterate", () => [...sql.exec("SELECT id, v FROM q")]);
    await see("q next", () => {
      const c = sql.exec("SELECT id FROM q");
      return [c.next(), c.next(), c.next(), c.columnNames];
    });
    await see("q error", () => sql.exec("SELECT nope FROM q"));
    await see("q syntax", () => sql.exec("SELEC"));
    await see("q params", () => sql.exec("SELECT ?", 1, 2));
    await see("q few params", () => sql.exec("SELECT ?, ?", 1));
    await see("q bool", () => sql.exec("SELECT ? AS x", true).one());
    await see("q undefined", () => sql.exec("SELECT ? AS x", undefined).one());
    await see("q null", () => sql.exec("SELECT ? AS x", null).one());
    await see("q bigint", () => sql.exec("SELECT ? AS x", 5n).one());
    await see("q begin", () => sql.exec("BEGIN"));
    await see("q size", () => typeof sql.databaseSize);
    await see("q cursor class", () => sql.exec("SELECT 1").constructor.name);
    await see("q unique", () => sql.exec("INSERT INTO q (id) VALUES (1)"));
    await see("q written", () => {
      const c = sql.exec("INSERT INTO q (v) VALUES ('a'), ('b')");
      return [c.rowsRead, c.rowsWritten];
    });
    await see("kv sync", () => typeof storage.kv);
    await see("alarm none", () => storage.getAlarm());
    await storage.setAlarm(new Date(Date.now() + 60000));
    await see("alarm set", async () =>
      Math.round(((await storage.getAlarm()) - Date.now()) / 1000),
    );
    await see("alarm delete", async () => {
      await storage.deleteAlarm();
      return storage.getAlarm();
    });
    await see("deleteAll", async () => {
      await storage.setAlarm(Date.now() + 60000);
      await storage.deleteAll();
      return [
        (await storage.list()).size,
        (await storage.getAlarm()) === null,
        sql.exec("SELECT count(*) AS n FROM sqlite_master WHERE name = 'q'").one(),
      ];
    });
  });
  await see("run alarm none", () => runDurableObjectAlarm(s));
  await runInDurableObject(s, (_: any, st: any) => st.storage.setAlarm(Date.now() + 60000));
  await see("run alarm", () => runDurableObjectAlarm(s));
  await see("alarm info", () => runInDurableObject(s, (i: any) => i.alarms));
  await runInDurableObject(s, (_: any, st: any) => st.storage.setAlarm(Date.now() + 30));
  await see("alarm fires", () =>
    vi.waitUntil(() => runInDurableObject(s, (i: any) => i.alarms.length > 1 && i.alarms), {
      timeout: 3000,
      interval: 20,
    }),
  );
});
