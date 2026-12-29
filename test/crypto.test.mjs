import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installCrypto } from '../src/crypto.mjs';

let tracked = 0;
const native = installCrypto(p => { tracked++; return p; }), was = (k, ...a) => native[k].apply(crypto.subtle, a), s = crypto.subtle, bytes = n => crypto.getRandomValues(new Uint8Array(n));

test('digest and HMAC give the native bytes, for every hash and size, on both sides of the size limit', async () => {
  for (const hash of ['SHA-1', 'SHA-256', 'SHA-384', 'SHA-512']) for (const n of [0, 1, 63, 64, 1000, 65536]) {
    const data = bytes(n), key = await s.importKey('raw', bytes(32), { name: 'HMAC', hash }, false, ['sign', 'verify']);
    assert.deepEqual(await s.digest(hash, data), await was('digest', hash, data));
    const mac = await s.sign('HMAC', key, data); assert.deepEqual(mac, await was('sign', 'HMAC', key, data)); assert.ok(mac instanceof ArrayBuffer);
    assert.equal(await s.verify('HMAC', key, mac, data), true);
    const bad = new Uint8Array(mac.slice(0)); bad[0] ^= 1;
    assert.equal(await s.verify('HMAC', key, bad, data), false); assert.equal(await s.verify('HMAC', key, mac.slice(1), data), false);
  }
});
test('a part of a larger buffer is read as that part', async () => { const b = bytes(100); assert.deepEqual(await s.digest('SHA-256', b.subarray(10, 20)), await was('digest', 'SHA-256', b.slice(10, 20))); });
test('a key without the right use, and wrong input, are refused as before', async () => {
  const key = await s.importKey('raw', bytes(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  await assert.rejects(s.sign('HMAC', key, bytes(1))); await assert.rejects(s.digest('MD5', bytes(1))); await assert.rejects(async () => s.digest('SHA-256', 'text'));
});
test('large input and other algorithms go to the native method and are tracked', async () => {
  tracked = 0; await s.digest('SHA-256', bytes(65536).buffer); assert.equal(tracked, 0);
  await s.digest('SHA-256', new Uint8Array(65537)); assert.equal(tracked, 1);
  const pair = await s.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']), sig = await s.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, bytes(5)); assert.equal(sig.byteLength, 64); assert.equal(tracked, 3);
});
