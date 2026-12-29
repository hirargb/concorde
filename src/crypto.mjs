// WebCrypto sends every call to a thread pool. For small HMAC and digest calls the thread switch costs more than the work, so
// they run in place with node:crypto. Anything else, and anything unusual, goes to the native method.
import { createHash, createHmac, KeyObject, timingSafeEqual } from 'node:crypto';

const SMALL = 65536, HASHES = { 'SHA-1': 'sha1', 'SHA-256': 'sha256', 'SHA-384': 'sha384', 'SHA-512': 'sha512' };
const nameOf = a => String(typeof a === 'string' ? a : a?.name).toUpperCase();
const small = d => (d instanceof ArrayBuffer || ArrayBuffer.isView(d)) && d.byteLength <= SMALL;
const view = d => (d instanceof ArrayBuffer ? new Uint8Array(d) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength));
const plain = b => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const hmac = (key, data) => createHmac(HASHES[key.algorithm.hash.name], KeyObject.from(key)).update(view(data)).digest();
const usable = (algorithm, key, use, data) => key instanceof CryptoKey && nameOf(algorithm) === 'HMAC' && key.algorithm.name === 'HMAC' && HASHES[key.algorithm.hash.name] && key.usages.includes(use) && small(data);

/** Replaces the small cases of SubtleCrypto and passes the rest through track(). */
export function installCrypto(track) {
  const subtle = Object.getPrototypeOf(crypto.subtle), native = {};
  for (const k of ['encrypt', 'decrypt', 'sign', 'verify', 'digest', 'generateKey', 'deriveKey', 'deriveBits', 'importKey', 'exportKey', 'wrapKey', 'unwrapKey']) {
    native[k] = subtle[k];
    subtle[k] = function (...a) { return track(native[k].apply(this, a)); };
  }
  const { digest, sign, verify } = subtle;
  subtle.digest = function (algorithm, data) { const h = HASHES[nameOf(algorithm)]; return h && small(data) ? Promise.resolve(plain(createHash(h).update(view(data)).digest())) : digest.call(this, algorithm, data); };
  subtle.sign = function (algorithm, key, data) { return usable(algorithm, key, 'sign', data) ? Promise.resolve(plain(hmac(key, data))) : sign.call(this, algorithm, key, data); };
  subtle.verify = function (algorithm, key, signature, data) {
    if (!usable(algorithm, key, 'verify', data) || !small(signature)) return verify.call(this, algorithm, key, signature, data);
    const want = hmac(key, data), have = view(signature);
    return Promise.resolve(want.length === have.length && timingSafeEqual(want, have));
  };
  return native;
}
