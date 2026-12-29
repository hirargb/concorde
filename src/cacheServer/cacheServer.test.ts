import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { test, type TestContext } from "node:test";

import { createTempDirectory } from "../../testkit/project.ts";
import { createCacheServer } from "./server.ts";
import { CacheStore } from "./store.ts";

const WRITE = "w".repeat(32);
const READ = "r".repeat(32);

async function start(t: TestContext, { maxBytes = 1_000_000, directory = "" } = {}) {
  const folder = directory || path.join(createTempDirectory(t), "cache");
  const store = new CacheStore(folder, maxBytes);
  const server = createCacheServer(store, { write: WRITE, read: READ }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as net.AddressInfo;
  const send = (method: string, address: string, options: RequestInit & { token?: string } = {}) =>
    fetch(`http://127.0.0.1:${port}${address}`, {
      ...options,
      method,
      headers: { authorization: `Bearer ${options.token ?? WRITE}`, ...options.headers },
    });
  return { folder, port, send };
}

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

test("Nx can store an output once and read it again", async (t) => {
  const { send } = await start(t);
  const body = randomBytes(200_000);
  assert.equal((await send("GET", "/v1/cache/123")).status, 404);
  assert.equal((await send("PUT", "/v1/cache/123", { body })).status, 200);
  assert.equal((await send("PUT", "/v1/cache/123", { body: "other" })).status, 409);
  const answer = await send("GET", "/v1/cache/123", { token: READ });
  assert.equal(answer.status, 200);
  assert.deepEqual(Buffer.from(await answer.arrayBuffer()), body);
});

test("Turborepo gets back the signature that it sent", async (t) => {
  const { send } = await start(t);
  const headers = { "x-artifact-tag": "c2lnbmVk", "x-artifact-duration": "1200", "x-other": "no" };
  assert.deepEqual(await (await send("GET", "/v8/artifacts/status")).json(), { status: "enabled" });
  const saved = await send("PUT", "/v8/artifacts/ab12?teamId=t", { body: "first", headers });
  assert.deepEqual([saved.status, await saved.json()], [202, { urls: [] }]);
  const again = { body: "second", headers: { "x-artifact-tag": "b3RoZXI=" } };
  assert.equal((await send("PUT", "/v8/artifacts/ab12", again)).status, 202);
  const answer = await send("GET", "/v8/artifacts/ab12");
  // The content and its signature must be from the same upload.
  assert.deepEqual(
    [await answer.text(), answer.headers.get("x-artifact-tag")],
    ["first", "c2lnbmVk"],
  );
  assert.equal(answer.headers.get("x-other"), null);
  const head = await send("HEAD", "/v8/artifacts/ab12");
  assert.deepEqual([head.status, head.headers.get("content-length")], [200, "5"]);
  const query = await send("POST", "/v8/artifacts", {
    body: JSON.stringify({ hashes: ["ab12", "ff", "../../x"] }),
  });
  const info = { size: 5, taskDurationMs: 1200, tag: "c2lnbmVk" };
  assert.deepEqual(await query.json(), { ab12: info, ff: null, "../../x": null });
  assert.equal((await send("POST", "/v8/artifacts/events", { body: "[]" })).status, 200);
});

test("Bazel can replace a result, and a file must have the content that its name says", async (t) => {
  const { send } = await start(t);
  const file = Buffer.from("compiled");
  const name = sha256(file);
  assert.equal((await send("PUT", `/bazel/v1/cas/${name}`, { body: "changed" })).status, 400);
  assert.equal((await send("GET", `/bazel/v1/cas/${name}`)).status, 404);
  assert.equal((await send("PUT", `/bazel/v1/cas/${name}`, { body: file })).status, 200);
  assert.equal(await (await send("GET", `/bazel/v1/cas/${name}`)).text(), "compiled");
  assert.equal((await send("GET", `/bazel/v1/ac/${name}`)).status, 404, "the kinds are separate");
  for (const body of ["one", "two"]) {
    assert.equal((await send("PUT", `/bazel/v1/ac/${name}`, { body })).status, 200);
  }
  assert.equal(await (await send("GET", `/bazel/v1/ac/${name}`)).text(), "two");
});

test("a token is necessary, and the token for reading cannot write", async (t) => {
  const { send, folder } = await start(t);
  for (const token of ["", "wrong", WRITE.slice(1), `${WRITE}x`]) {
    assert.equal((await send("GET", "/v1/cache/1", { token })).status, 401);
    assert.equal((await send("PUT", "/v1/cache/1", { token, body: "x" })).status, 401);
  }
  assert.equal((await send("PUT", "/v1/cache/1", { token: READ, body: "x" })).status, 403);
  assert.equal((await send("GET", "/v1/cache/1")).status, 404);
  const store = new CacheStore(folder, 1);
  assert.throws(() => createCacheServer(store, { write: "short" }), /32 characters/);
  assert.throws(() => createCacheServer(store, { write: WRITE, read: WRITE }), /different/);
});

test("a path cannot leave the folder of the cache", async (t) => {
  const { port, folder } = await start(t);
  // fetch() would clean the path before it sends it.
  const sendRaw = async (target: string) => {
    const socket = net.connect(port, "127.0.0.1");
    const head = `PUT ${target} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${WRITE}\r\n`;
    socket.end(`${head}content-length: 1\r\nconnection: close\r\n\r\nx`);
    let text = "";
    for await (const chunk of socket) text += chunk;
    return text.split("\r\n")[0];
  };
  for (const name of ["../../../escaped", "..%2f..%2fescaped", "a/b", ".", "%00"]) {
    assert.match(String(await sendRaw(`/v1/cache/${name}`)), /40[04]/, name);
  }
  assert.deepEqual(fs.readdirSync(path.dirname(folder)), ["cache"]);
  assert.deepEqual(fs.readdirSync(folder).sort(), ["ffci-cache.txt", "incoming"]);
});

test("an upload that stops early leaves nothing", async (t) => {
  const { port, send, folder } = await start(t);
  const socket = net.connect(port, "127.0.0.1");
  const head = `PUT /v1/cache/77 HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${WRITE}\r\n`;
  socket.write(`${head}content-length: 1000\r\n\r\nonly a part`);
  const incoming = path.join(folder, "incoming");
  while (fs.readdirSync(incoming).length === 0) await new Promise((next) => setTimeout(next, 5));
  assert.equal((await send("GET", "/v1/cache/77")).status, 404, "not visible while it runs");
  socket.destroy();
  while (fs.readdirSync(incoming).length > 0) await new Promise((next) => setTimeout(next, 5));
  assert.equal((await send("GET", "/v1/cache/77")).status, 404);
  assert.equal((await send("PUT", "/v1/cache/77", { body: "complete" })).status, 200);
});

test("the oldest unused entries go when the limit is reached", async (t) => {
  const { send, folder } = await start(t, { maxBytes: 1_000 });
  const put = (hash: string) => send("PUT", `/v1/cache/${hash}`, { body: "x".repeat(300) });
  const age = (hash: string, seconds: number) => {
    const at = new Date(Date.now() - seconds * 1_000);
    fs.utimesSync(path.join(folder, "nx", hash.slice(0, 2), hash), at, at);
  };
  await put("aa");
  await put("bb");
  await put("cc");
  age("aa", 30);
  age("bb", 20);
  age("cc", 10);
  // Now "aa" is in use again, so "bb" is the oldest.
  assert.equal((await send("GET", "/v1/cache/aa")).status, 200);
  await put("dd");
  const isThere = async (hash: string) => (await send("GET", `/v1/cache/${hash}`)).status === 200;
  const present = await Promise.all(["aa", "bb", "cc", "dd"].map(isThere));
  assert.deepEqual(present, [true, false, true, true]);
});

test("the cache survives a new start and refuses a folder with other files", async (t) => {
  const { send, folder } = await start(t);
  await send("PUT", "/v1/cache/5", { body: "kept" });
  const second = await start(t, { directory: folder });
  assert.equal(await (await second.send("GET", "/v1/cache/5")).text(), "kept");
  const other = createTempDirectory(t);
  fs.mkdirSync(path.join(other, "incoming"));
  fs.writeFileSync(path.join(other, "incoming/photo.jpg"), "mine");
  assert.throws(() => new CacheStore(other, 1), /has other files/);
  assert.ok(fs.existsSync(path.join(other, "incoming/photo.jpg")));
});
