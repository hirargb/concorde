import { env as bindings } from "cloudflare:test";
import { it } from "vitest";

import { compareAnswers, see } from "../observe.ts";

const env = bindings as any;
const now = () => Math.floor(Date.now() / 1000);
compareAnswers("kv");

it("kv", async () => {
  const { KV } = env;
  const enc = new TextEncoder();
  await see("put", () => KV.put("a", "1"));
  await see("get", () => KV.get("a"));
  await see("get missing", () => KV.get("zz"));
  await KV.put("json", JSON.stringify({ x: [1] }));
  await KV.put("buf", enc.encode("héy"));
  await KV.put("ab", enc.encode("hey").buffer);
  await KV.put("stream", new Response("streamed").body);
  await KV.put("number", 5 as any);
  await KV.put("meta", "m", { metadata: { k: 1 }, expirationTtl: 100 });
  await KV.put("empty", "");
  await see("json", () => KV.get("json", "json"));
  await see("json opt", () => KV.get("json", { type: "json" }));
  await see("buf", () => KV.get("buf"));
  await see("ab", () => KV.get("ab", "arrayBuffer"));
  await see("stream", async () => new Response(await KV.get("stream", "stream")).text());
  await see("number", () => KV.get("number"));
  await see("empty", () => KV.get("empty"));
  await see("bad json", () => KV.get("a", "json").then(() => KV.get("buf", "json")));
  await see("bad type", () => KV.get("a", "xml"));
  await see("meta", () => KV.getWithMetadata("meta"));
  await see("meta missing", () => KV.getWithMetadata("zz"));
  await see("meta json", () => KV.getWithMetadata("json", "json"));
  await see("bulk", () => KV.get(["a", "zz"]));
  await see("bulk json", () => KV.get(["json"], "json"));
  await see("bulk meta", () => KV.getWithMetadata(["meta", "a", "zz"]));
  await see("bulk none", () => KV.get([]));
  await see("list", async () => {
    const l = await KV.list();
    for (const k of l.keys)
      if (k.expiration) k.expiration = Math.round((k.expiration - now()) / 10) * 10;
    return l;
  });
  await see("list prefix", () => KV.list({ prefix: "a" }));
  await see("list pages", async () => {
    const p = await KV.list({ limit: 2 });
    const q = await KV.list({ limit: 2, cursor: p.cursor });
    return [
      p.keys.map((k: any) => k.name),
      p.list_complete,
      typeof p.cursor,
      q.keys.map((k: any) => k.name),
    ];
  });
  await see("list limit 0", async () => (await KV.list({ limit: 0 })).keys.length);
  await see("list limit big", () => KV.list({ limit: 2000 }));
  await see("delete", () => KV.delete("a"));
  await see("after delete", () => KV.get("a"));
  await see("delete missing", () => KV.delete("zz"));
  await see("empty key", () => KV.get(""));
  await see("put empty key", () => KV.put("", "x"));
  await see("dot", () => KV.get("."));
  await see("put dots", () => KV.put("..", "x"));
  await see("delete dot", () => KV.delete("."));
  await see("delete empty", () => KV.delete(""));
  await see("long key", () => KV.get("x".repeat(513)));
  await see("put long", () => KV.put("x".repeat(513), "x"));
  await see("ttl 10", () => KV.put("t", "x", { expirationTtl: 10 }));
  await see("ttl 0", () => KV.put("t", "x", { expirationTtl: 0 }));
  await see("ttl NaN", () => KV.put("t", "x", { expirationTtl: "x" }));
  await see("exp past", () => KV.put("t", "x", { expiration: 5 }));
  await see("big meta", () => KV.put("t", "x", { metadata: "x".repeat(1100) }));
  await see("cache ttl", () => KV.get("json", { cacheTtl: 5 }));
  await see("put object", () => KV.put("o", {} as any));
  await see("put undefined", () => KV.put("u", undefined as any));
  await see("put null", () => KV.put("u", null as any).then(() => KV.get("u")));
  await see("order", async () => {
    for (const k of ["b", "B", "é", "_", "1"]) await KV.put("o/" + k, "x");
    return (await KV.list({ prefix: "o/" })).keys.map((k: any) => k.name);
  });
  await see("classes", () => [
    KV.constructor.name,
    env.JOBS.constructor.name,
    env.ROOM.constructor.name,
    Object.keys(env).sort(),
  ]);
});
