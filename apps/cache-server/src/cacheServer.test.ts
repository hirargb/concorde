import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { createTempDirectory } from "#testkit/project";

import { createCacheServer } from "./server.ts";
import { CacheStore } from "./store.ts";

const WRITE = "w".repeat(32);
const READ = "r".repeat(32);

async function start(t: NodeTest.TestContext, { maxBytes = 1_000_000, directory = "" } = {}) {
  const folder = directory || NodePath.join(createTempDirectory(t), "cache");
  const store = new CacheStore(folder, maxBytes);
  const server = createCacheServer(store, { write: WRITE, read: READ }).listen(0, "127.0.0.1");
  await NodeEvents.once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as NodeNet.AddressInfo;
  const send = (method: string, address: string, options: RequestInit & { token?: string } = {}) =>
    fetch(`http://127.0.0.1:${port}${address}`, {
      ...options,
      method,
      headers: { authorization: `Bearer ${options.token ?? WRITE}`, ...options.headers },
    });
  return { folder, port, send };
}

const sha256 = (data: Buffer) => NodeCrypto.createHash("sha256").update(data).digest("hex");

NodeTest.test("Nx can store an output once and read it again", async (t) => {
  const { send } = await start(t);
  const body = NodeCrypto.randomBytes(200_000);
  NodeAssert.equal((await send("GET", "/v1/cache/123")).status, 404);
  NodeAssert.equal((await send("PUT", "/v1/cache/123", { body })).status, 200);
  NodeAssert.equal((await send("PUT", "/v1/cache/123", { body: "other" })).status, 409);
  const answer = await send("GET", "/v1/cache/123", { token: READ });
  NodeAssert.equal(answer.status, 200);
  NodeAssert.deepEqual(Buffer.from(await answer.arrayBuffer()), body);
});

NodeTest.test("Turborepo gets back the signature that it sent", async (t) => {
  const { send } = await start(t);
  const headers = { "x-artifact-tag": "c2lnbmVk", "x-artifact-duration": "1200", "x-other": "no" };
  NodeAssert.deepEqual(await (await send("GET", "/v8/artifacts/status")).json(), {
    status: "enabled",
  });
  const saved = await send("PUT", "/v8/artifacts/ab12?teamId=t", { body: "first", headers });
  NodeAssert.deepEqual([saved.status, await saved.json()], [202, { urls: [] }]);
  const again = { body: "second", headers: { "x-artifact-tag": "b3RoZXI=" } };
  NodeAssert.equal((await send("PUT", "/v8/artifacts/ab12", again)).status, 202);
  const answer = await send("GET", "/v8/artifacts/ab12");
  // The content and its signature must be from the same upload.
  NodeAssert.deepEqual(
    [await answer.text(), answer.headers.get("x-artifact-tag")],
    ["first", "c2lnbmVk"],
  );
  NodeAssert.equal(answer.headers.get("x-other"), null);
  const head = await send("HEAD", "/v8/artifacts/ab12");
  NodeAssert.deepEqual([head.status, head.headers.get("content-length")], [200, "5"]);
  const query = await send("POST", "/v8/artifacts", {
    body: JSON.stringify({ hashes: ["ab12", "ff", "../../x"] }),
  });
  const info = { size: 5, taskDurationMs: 1200, tag: "c2lnbmVk" };
  NodeAssert.deepEqual(await query.json(), { ab12: info, ff: null, "../../x": null });
  NodeAssert.equal((await send("POST", "/v8/artifacts/events", { body: "[]" })).status, 200);
});

NodeTest.test(
  "Bazel can replace a result, and a file must have the content that its name says",
  async (t) => {
    const { send } = await start(t);
    const file = Buffer.from("compiled");
    const name = sha256(file);
    NodeAssert.equal((await send("PUT", `/bazel/v1/cas/${name}`, { body: "changed" })).status, 400);
    NodeAssert.equal((await send("GET", `/bazel/v1/cas/${name}`)).status, 404);
    NodeAssert.equal((await send("PUT", `/bazel/v1/cas/${name}`, { body: file })).status, 200);
    NodeAssert.equal(await (await send("GET", `/bazel/v1/cas/${name}`)).text(), "compiled");
    NodeAssert.equal(
      (await send("GET", `/bazel/v1/ac/${name}`)).status,
      404,
      "the kinds are separate",
    );
    for (const body of ["one", "two"]) {
      NodeAssert.equal((await send("PUT", `/bazel/v1/ac/${name}`, { body })).status, 200);
    }
    NodeAssert.equal(await (await send("GET", `/bazel/v1/ac/${name}`)).text(), "two");
  },
);

NodeTest.test("a token is necessary, and the token for reading cannot write", async (t) => {
  const { send, folder } = await start(t);
  for (const token of ["", "wrong", WRITE.slice(1), `${WRITE}x`]) {
    NodeAssert.equal((await send("GET", "/v1/cache/1", { token })).status, 401);
    NodeAssert.equal((await send("PUT", "/v1/cache/1", { token, body: "x" })).status, 401);
  }
  NodeAssert.equal((await send("PUT", "/v1/cache/1", { token: READ, body: "x" })).status, 403);
  NodeAssert.equal((await send("GET", "/v1/cache/1")).status, 404);
  const store = new CacheStore(folder, 1);
  NodeAssert.throws(() => createCacheServer(store, { write: "short" }), /32 characters/);
  NodeAssert.throws(() => createCacheServer(store, { write: WRITE, read: WRITE }), /different/);
});

NodeTest.test("a path cannot leave the folder of the cache", async (t) => {
  const { port, folder } = await start(t);
  // fetch() would clean the path before it sends it.
  const sendRaw = async (target: string) => {
    const socket = NodeNet.connect(port, "127.0.0.1");
    const head = `PUT ${target} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${WRITE}\r\n`;
    socket.end(`${head}content-length: 1\r\nconnection: close\r\n\r\nx`);
    let text = "";
    for await (const chunk of socket) text += chunk;
    return text.split("\r\n")[0];
  };
  for (const name of ["../../../escaped", "..%2f..%2fescaped", "a/b", ".", "%00"]) {
    NodeAssert.match(String(await sendRaw(`/v1/cache/${name}`)), /40[04]/, name);
  }
  NodeAssert.deepEqual(NodeFS.readdirSync(NodePath.dirname(folder)), ["cache"]);
  NodeAssert.deepEqual(NodeFS.readdirSync(folder).sort(), ["ffci-cache.txt", "incoming"]);
});

NodeTest.test("an upload that stops early leaves nothing", async (t) => {
  const { port, send, folder } = await start(t);
  const socket = NodeNet.connect(port, "127.0.0.1");
  const head = `PUT /v1/cache/77 HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${WRITE}\r\n`;
  socket.write(`${head}content-length: 1000\r\n\r\nonly a part`);
  const incoming = NodePath.join(folder, "incoming");
  while (NodeFS.readdirSync(incoming).length === 0)
    await new Promise((next) => setTimeout(next, 5));
  NodeAssert.equal((await send("GET", "/v1/cache/77")).status, 404, "not visible while it runs");
  socket.destroy();
  while (NodeFS.readdirSync(incoming).length > 0) await new Promise((next) => setTimeout(next, 5));
  NodeAssert.equal((await send("GET", "/v1/cache/77")).status, 404);
  NodeAssert.equal((await send("PUT", "/v1/cache/77", { body: "complete" })).status, 200);
});

NodeTest.test("the oldest unused entries go when the limit is reached", async (t) => {
  const { send, folder } = await start(t, { maxBytes: 1_000 });
  const put = (hash: string) => send("PUT", `/v1/cache/${hash}`, { body: "x".repeat(300) });
  const age = (hash: string, seconds: number) => {
    const at = new Date(Date.now() - seconds * 1_000);
    NodeFS.utimesSync(NodePath.join(folder, "nx", hash.slice(0, 2), hash), at, at);
  };
  await put("aa");
  await put("bb");
  await put("cc");
  age("aa", 30);
  age("bb", 20);
  age("cc", 10);
  // Now "aa" is in use again, so "bb" is the oldest.
  NodeAssert.equal((await send("GET", "/v1/cache/aa")).status, 200);
  await put("dd");
  const isThere = async (hash: string) => (await send("GET", `/v1/cache/${hash}`)).status === 200;
  const present = await Promise.all(["aa", "bb", "cc", "dd"].map(isThere));
  NodeAssert.deepEqual(present, [true, false, true, true]);
});

NodeTest.test("the cache survives a new start and refuses a folder with other files", async (t) => {
  const { send, folder } = await start(t);
  await send("PUT", "/v1/cache/5", { body: "kept" });
  const second = await start(t, { directory: folder });
  NodeAssert.equal(await (await second.send("GET", "/v1/cache/5")).text(), "kept");
  const other = createTempDirectory(t);
  NodeFS.mkdirSync(NodePath.join(other, "incoming"));
  NodeFS.writeFileSync(NodePath.join(other, "incoming/photo.jpg"), "mine");
  NodeAssert.throws(() => new CacheStore(other, 1), /has other files/);
  NodeAssert.ok(NodeFS.existsSync(NodePath.join(other, "incoming/photo.jpg")));
});
