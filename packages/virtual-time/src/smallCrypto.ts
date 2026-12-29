import * as NodeCrypto from "node:crypto";

type Track = <T>(work: Promise<T>) => Promise<T>;
type NativeMethod = (...args: unknown[]) => Promise<unknown>;

/** Above this size the work costs more than the change to another thread. */
const SMALL_BYTES = 65_536;

const HASHES: Readonly<Record<string, string>> = {
  "SHA-1": "sha1",
  "SHA-256": "sha256",
  "SHA-384": "sha384",
  "SHA-512": "sha512",
};

const METHODS = [
  "encrypt",
  "decrypt",
  "sign",
  "verify",
  "digest",
  "generateKey",
  "deriveKey",
  "deriveBits",
  "importKey",
  "exportKey",
  "wrapKey",
  "unwrapKey",
] as const;

function algorithmName(algorithm: unknown): string {
  if (typeof algorithm === "string") return algorithm.toUpperCase();
  if (typeof algorithm !== "object" || algorithm === null) return "";
  return String(Reflect.get(algorithm, "name")).toUpperCase();
}

function smallBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer && data.byteLength <= SMALL_BYTES) return new Uint8Array(data);
  if (ArrayBuffer.isView(data) && data.byteLength <= SMALL_BYTES) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function smallHmac(
  usage: "sign" | "verify",
  algorithm: unknown,
  key: unknown,
  data: unknown,
): Buffer | null {
  if (algorithmName(algorithm) !== "HMAC" || !(key instanceof CryptoKey)) return null;
  if (key.algorithm.name !== "HMAC" || !key.usages.includes(usage)) return null;
  const hash = HASHES[algorithmName(Reflect.get(key.algorithm, "hash"))];
  const bytes = smallBytes(data);
  return hash && bytes
    ? NodeCrypto.createHmac(hash, NodeCrypto.KeyObject.from(key)).update(bytes).digest()
    : null;
}

const toArrayBuffer = (buffer: Buffer) => new Uint8Array(buffer).buffer;

/**
 * WebCrypto sends every call to a thread pool. A request signs and checks tokens many times, and for
 * small input the change of thread costs more than the work, so HMAC and digests run in place. All
 * other calls go to the native method, inside track().
 */
export function installSmallCrypto(track: Track): void {
  const subtle: object = Object.getPrototypeOf(crypto.subtle);
  const tracked = (name: (typeof METHODS)[number]): NativeMethod => {
    const native: NativeMethod = Reflect.get(subtle, name);
    return function (this: unknown, ...args) {
      return track(Reflect.apply(native, this, args));
    };
  };
  const methods: Record<string, NativeMethod> = Object.fromEntries(
    METHODS.map((name) => [name, tracked(name)]),
  );
  const { digest, sign, verify } = methods as Record<"digest" | "sign" | "verify", NativeMethod>;

  methods["digest"] = function (this: unknown, algorithm, data, ...rest) {
    const hash = HASHES[algorithmName(algorithm)];
    const bytes = smallBytes(data);
    if (!hash || !bytes) return Reflect.apply(digest, this, [algorithm, data, ...rest]);
    return Promise.resolve(toArrayBuffer(NodeCrypto.createHash(hash).update(bytes).digest()));
  };
  methods["sign"] = function (this: unknown, algorithm, key, data) {
    const signature = smallHmac("sign", algorithm, key, data);
    if (!signature) return Reflect.apply(sign, this, [algorithm, key, data]);
    return Promise.resolve(toArrayBuffer(signature));
  };
  methods["verify"] = function (this: unknown, algorithm, key, signature, data) {
    const expected = smallHmac("verify", algorithm, key, data);
    const actual = smallBytes(signature);
    if (!expected || !actual) {
      return Reflect.apply(verify, this, [algorithm, key, signature, data]);
    }
    return Promise.resolve(
      expected.length === actual.length && NodeCrypto.timingSafeEqual(expected, actual),
    );
  };
  Object.assign(subtle, methods);
}
