import { env as bindings } from "cloudflare:test";
import { it } from "vitest";

import { compareAnswers, see } from "../observe.ts";

const env = bindings as any;
compareAnswers("cache");

it("cache", async () => {
  const c = (caches as any).default;
  const u = "https://x.test/a";
  const put = (h: any, st = 200, url = u) =>
    c.put(url, new Response("v", { status: st, headers: h }));
  const got = async (url = u, init?: any) => {
    const r = await c.match(new Request(url, init));
    return r ? [r.status, r.headers.get("cf-cache-status"), await r.text()] : "none";
  };
  await see("c none", () => got());
  await see("c no header", async () => {
    await put({});
    return got();
  });
  await see("c max-age", async () => {
    await put({ "Cache-Control": "max-age=60" });
    return got();
  });
  await see("c open", async () => {
    const o = await caches.open("o");
    return [typeof (await o.match(u)), typeof (await c.match(u))];
  });
  await see("c delete", async () => [await c.delete(u), await c.delete(u), await got()]);
  for (const [n, h, st] of [
    ["no-store", { "Cache-Control": "no-store" }],
    ["private", { "Cache-Control": "private, max-age=60" }],
    ["cookie", { "Cache-Control": "max-age=60", "Set-Cookie": "a=1" }],
    ["expires", { Expires: new Date(Date.now() + 60000).toUTCString() }],
    ["s-maxage", { "Cache-Control": "s-maxage=60" }],
    ["zero", { "Cache-Control": "max-age=0" }],
    ["404", { "Cache-Control": "max-age=60" }, 404],
    ["500", { "Cache-Control": "max-age=60" }, 500],
    ["vary", { "Cache-Control": "max-age=60", Vary: "*" }],
    ["206", { "Cache-Control": "max-age=60" }, 206],
    ["public", { "Cache-Control": "public" }],
    ["no-cache", { "Cache-Control": "no-cache, max-age=60" }],
    ["etag", { ETag: '"1"' }],
    ["last-modified", { "Last-Modified": new Date(1e12).toUTCString() }],
  ] as any)
    await see("c " + n, async () => {
      const url = "https://x.test/" + n;
      await put(h, st, url);
      return got(url);
    });
  await see("c post put", () => c.put(new Request(u, { method: "POST" }), new Response("v")));
  await see("c post match", () => got(u, { method: "POST" }));
  await see("c ignore", async () => {
    await put({ "Cache-Control": "max-age=60" });
    return [
      typeof (await c.match(new Request(u, { method: "POST" }), { ignoreMethod: true })),
      typeof (await c.match(u + "?q")),
      typeof (await c.match(u + "#h")),
    ];
  });
  await see("c range", async () => {
    const r = await c.match(new Request(u, { headers: { Range: "bytes=0-0" } }));
    return [r?.status, await r?.text()];
  });
  await see("c if-none", async () => {
    await put({ "Cache-Control": "max-age=60", ETag: '"t"' });
    const r = await c.match(new Request(u, { headers: { "If-None-Match": '"t"' } }));
    return r?.status;
  });
});

it("cache next", async () => {
  await see("c next test", async () => typeof (await caches.default.match("https://x.test/a")));
});
