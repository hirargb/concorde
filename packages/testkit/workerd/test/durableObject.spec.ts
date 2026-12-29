import { env as bindings, SELF, listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { it } from "vitest";

import { compareAnswers, see } from "../observe.ts";
import { Room } from "../src/index.ts";

const env = bindings as any;
compareAnswers("durableObject");

it("durable", async () => {
  const id = env.ROOM.idFromName("one");
  const s = env.ROOM.get(id);
  await see("id", () => [
    id.toString().length,
    id.name,
    id.equals(env.ROOM.idFromName("one")),
    id.equals(env.ROOM.newUniqueId()),
    env.ROOM.idFromString(id.toString()).equals(id),
    env.ROOM.idFromString(id.toString()).name,
    env.ROOM.newUniqueId().name,
    id.constructor.name,
    s.constructor.name,
    s.name,
    s.id.equals(id),
  ]);
  await see("bad id", () => env.ROOM.idFromString("abc"));
  await see("other id", () => env.ROOM.idFromString(env.OLD.newUniqueId().toString()));
  await see("rpc", () => s.add(2));
  await see("rpc again", () => s.add(3));
  await see("getter", () => s.size);
  await see("field", () => s.field);
  await see("no method", () => s.nope());
  await see("no property", () => s.nope);
  await see("own value call", () => s.slowAdd());
  await see("cloned", async () => {
    const a: any = { n: 1 };
    const r = await s.sync(a);
    return [a, r];
  });
  await see("rpc error", () => s.fail());
  await see("error class", async () =>
    s.fail().catch((e: any) => [e instanceof RangeError, e.remote, e.constructor.name]),
  );
  await see("not cloneable", () => s.notCloneable());
  await see("send symbol", () => s.sync(Symbol("x")));
  await see("returned function", async () => {
    const f = await s.func();
    return [typeof f, await f(4)];
  });
  await see("me", () => s.me());
  await see("no fetch", () => s.fetch("http://x/"));
  await see("race", () => Promise.all([s.race(), s.race(), s.race()]));
  await see("instance", () =>
    runInDurableObject(s, async (i: any, state: any) => [
      i instanceof Room,
      i.created,
      i.field,
      state.id.toString() === id.toString(),
      state.id.name,
      state.constructor.name,
      Object.keys(await Object.fromEntries(await state.storage.list())),
    ]),
  );
  await see("run throws", () =>
    runInDurableObject(s, () => {
      throw new TypeError("inside");
    }),
  );
  await see("two instances", async () => {
    const t = env.ROOM.get(env.ROOM.idFromName("one"));
    return [await t.add(1), await runInDurableObject(t, (i: any) => i.created)];
  });
  await see("ids", async () =>
    (await listDurableObjectIds(env.ROOM)).map((i: any) => [i.equals(id), i.name]),
  );
  const old = env.OLD.get(env.OLD.idFromName("x"));
  await see("old fetch", async () =>
    (await old.fetch("http://x/path", { method: "POST", body: "b" })).text(),
  );
  await see("old rpc", () => old.hidden());
  await see("getByName", () => env.ROOM.getByName("one").add(0));
  await see("env module", async () => (await SELF.fetch("http://x/env")).json());
  await see("jurisdiction", () => typeof env.ROOM.jurisdiction);
});
