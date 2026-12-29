import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { installSmallCrypto } from "./smallCrypto.ts";

const { subtle } = crypto;
const native = { digest: subtle.digest.bind(subtle), sign: subtle.sign.bind(subtle) };
const SIZE_LIMIT = 65_536;

let trackedCalls = 0;
installSmallCrypto((work) => {
  trackedCalls++;
  return work;
});
NodeTest.beforeEach(() => {
  trackedCalls = 0;
});

const randomBytes = (size: number) => {
  const bytes = new Uint8Array(size);
  for (let at = 0; at < size; at += SIZE_LIMIT) {
    crypto.getRandomValues(bytes.subarray(at, at + SIZE_LIMIT));
  }
  return bytes;
};
const importHmacKey = (hash: string, usages: ("sign" | "verify")[]) =>
  subtle.importKey("raw", randomBytes(32), { name: "HMAC", hash }, false, usages);

for (const hash of ["SHA-1", "SHA-256", "SHA-384", "SHA-512"]) {
  NodeTest.test(
    `${hash}: digest and HMAC give the native bytes, below and above the size limit`,
    async () => {
      const key = await importHmacKey(hash, ["sign", "verify"]);
      for (const size of [0, 1, 64, 1_000, SIZE_LIMIT, SIZE_LIMIT + 1]) {
        const data = randomBytes(size);
        NodeAssert.deepEqual(await subtle.digest(hash, data), await native.digest(hash, data));
        const signature = await subtle.sign("HMAC", key, data);
        NodeAssert.ok(signature instanceof ArrayBuffer);
        NodeAssert.deepEqual(signature, await native.sign("HMAC", key, data));

        const changed = new Uint8Array(signature.slice(0));
        changed[0] = (changed[0] ?? 0) ^ 1;
        NodeAssert.equal(await subtle.verify("HMAC", key, signature, data), true);
        NodeAssert.equal(await subtle.verify("HMAC", key, changed, data), false);
        NodeAssert.equal(await subtle.verify("HMAC", key, signature.slice(1), data), false);
      }
    },
  );
}

NodeTest.test("a view of a larger buffer is read as that part only", async () => {
  const bytes = randomBytes(100);
  NodeAssert.deepEqual(
    await subtle.digest("SHA-256", bytes.subarray(10, 20)),
    await native.digest("SHA-256", bytes.slice(10, 20)),
  );
});

NodeTest.test("a key without the right use and wrong input are refused", async () => {
  const verifyOnly = await importHmacKey("SHA-256", ["verify"]);
  await NodeAssert.rejects(subtle.sign("HMAC", verifyOnly, randomBytes(1)));
  await NodeAssert.rejects(subtle.digest("MD5", randomBytes(1)));
  await NodeAssert.rejects(async () => Reflect.apply(subtle.digest, subtle, ["SHA-256", "text"]));
});

NodeTest.test("the clock tracks only the calls that go to the thread pool", async () => {
  await subtle.digest("SHA-256", new Uint8Array(SIZE_LIMIT));
  NodeAssert.equal(trackedCalls, 0);
  await subtle.digest("SHA-256", new Uint8Array(SIZE_LIMIT + 1));
  NodeAssert.equal(trackedCalls, 1);
  await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  NodeAssert.equal(trackedCalls, 2);
});
