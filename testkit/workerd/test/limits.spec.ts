import { env as bindings, runInDurableObject } from "cloudflare:test";
import { it } from "vitest";

import { compareAnswers, see } from "../observe.ts";
import { Custom } from "../src/index.ts";

const env = bindings as any;
const room = (n: string) => env.ROOM.get(env.ROOM.idFromName(n));
const info = (p: any) =>
  p.then(
    () => "ok",
    (e: any) =>
      typeof e === "object"
        ? [
            e.name,
            e.message,
            e.constructor.name,
            e instanceof Custom,
            e.extra ?? null,
            e.remote ?? null,
            e.cause?.message ?? null,
            typeof e.stack,
          ]
        : ["value", e],
  );
compareAnswers("limits");

it("limits", async () => {
  const s = room("l");
  const o = env.OLD.get(env.OLD.idFromName("l"));
  const inside = (st: any, f: any) =>
    runInDurableObject(st, (_: any, state: any) => f(state.storage));
  await see("key long", () => inside(s, (st: any) => st.put("k".repeat(2049), 1)));
  await see("key long old", () => inside(o, (st: any) => st.put("k".repeat(2049), 1)));
  await see("key empty", () =>
    inside(s, async (st: any) => {
      await st.put("", 1);
      return st.get("");
    }),
  );
  await see("value big", () => inside(s, (st: any) => st.put("k", "x".repeat(2_200_000))));
  await see("value big old", () => inside(o, (st: any) => st.put("k", "x".repeat(131_073))));
  await see("value ok old", () => inside(o, (st: any) => st.put("k", "x".repeat(131_000))));
  const many = Object.fromEntries(Array.from({ length: 129 }, (_, i) => ["m" + i, i]));
  await see("many", () => inside(s, (st: any) => st.put(many)));
  await see("many old", () => inside(o, (st: any) => st.put(many)));
  await see("many get", () =>
    inside(s, (st: any) => st.get(Object.keys(many)).then((m: any) => m.size)),
  );
  await see("many get old", () => inside(o, (st: any) => st.get(Object.keys(many))));
  await see("many delete", () => inside(s, (st: any) => st.delete(Object.keys(many))));
  await see("old sql", () => inside(o, (st: any) => st.sql.exec("SELECT 1").one()));
  await see("old size", () => inside(o, (st: any) => st.sql.databaseSize));
  await see("old kv", () => inside(o, (st: any) => typeof st.kv));
  await see("old txsync", () => inside(o, (st: any) => st.transactionSync(() => 1)));
  await see("txsync async", () => inside(s, (st: any) => st.transactionSync(async () => 1)));
  await see("kv api", () =>
    inside(s, (st: any) => {
      st.kv.put("z", { a: 1 });
      return [
        st.kv.get("z"),
        st.kv.get("no"),
        [...st.kv.list({ prefix: "z" })],
        st.kv.delete("z"),
        st.kv.delete("z"),
      ];
    }),
  );
  await see("list bad limit", () => inside(s, (st: any) => st.list({ limit: 0 })));
  await see("list both", () => inside(s, (st: any) => st.list({ start: "a", startAfter: "b" })));
  await see("get number", () => inside(s, (st: any) => st.get(5)));
  await see("put no value", () => inside(s, (st: any) => st.put("x")));
  await see("alarm past", () =>
    inside(s, async (st: any) => {
      await st.setAlarm(1);
      return typeof (await st.getAlarm());
    }),
  );
  await see("alarm bad", () => inside(s, (st: any) => st.setAlarm(NaN)));
  await see("alarm no handler", () => inside(o, (st: any) => st.setAlarm(Date.now() + 9e5)));
  await see("size", () => inside(room("size"), (st: any) => st.sql.databaseSize));
  await see("block", () => info(room("b").block()));
  await see("after block", () => info(room("b").nothing()));
  await see("order", () =>
    inside(room("o"), async (st: any) => {
      for (const k of ["b", "B", "é", "_", "1"]) await st.put(k, 1);
      return st.list();
    }),
  );
});
