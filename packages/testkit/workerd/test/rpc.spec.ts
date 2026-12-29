import { env as bindings } from "cloudflare:test";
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
compareAnswers("rpc");

it("rpc", async () => {
  const s = room("a");
  for (const k of ["custom", "text", "object", "dom", "cause"]) await see(k, () => info(s[k]()));
  await see("plain class", () => s.plainClass());
  await see("nested", async () => {
    const r = await s.nested();
    return [await r.deep.up(), r.list];
  });
  await see("pipeline", () => s.nested().deep.up());
  await see("pipeline value", () => s.nested().list);
  await see("target", async () => {
    using c = await s.counter();
    return [await c.up(), await c.up(), await c.value, await info(c.n)];
  });
  await see("target pipeline", () => s.counter().up());
  await see("response", async () => {
    const r = await s.response();
    return [r.status, await r.text()];
  });
  await see("callback", () => s.callBack((x: number) => x * 10));
  await see("nothing", () => s.nothing());
  await see("private", () => s._private());
  await see("echo", () =>
    s.echo([
      new Date(1),
      new Set([1]),
      /x/g.source,
      null,
      undefined,
      5n === 5n,
      new Uint8Array([1]),
      new Map([["a", { b: 1 }]]),
    ]),
  );
  await see("echo error", async () => {
    const e = await s.echo(new RangeError("r"));
    return [e.name, e.message, e instanceof RangeError];
  });
  await see("send class", () =>
    s.echo(new Custom("x")).then((e: any) => [e.name, e.message, e.constructor.name]),
  );
  await see("typeof stub.x", () => [typeof s.anything, typeof s.id, "add" in s, String(s)]);
  await see("then", () => typeof s.then);
  await see("alarm by rpc", () => s.alarm());
  await see("constructor by rpc", () => s.constructor.name);
  await see("toString by rpc", () => s.hasOwnProperty("x"));
  await see("frozen", () => s.echo(Object.create(null, { a: { value: 1, enumerable: true } })));
  await see("args", () => s.echo());
});
