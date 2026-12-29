import * as NodeCrypto from "node:crypto";

import type { IsolatedStore } from "#shared/isolatedStore";

type Body = ConstructorParameters<typeof Response>[0];

interface HttpMetadata {
  readonly contentType?: string;
  readonly contentLanguage?: string;
  readonly contentDisposition?: string;
  readonly contentEncoding?: string;
  readonly cacheControl?: string;
}

interface StoredObject {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly etag: string;
  readonly uploaded: Date;
  readonly httpMetadata: HttpMetadata;
  readonly customMetadata: Readonly<Record<string, string>>;
}

interface PutOptions {
  readonly httpMetadata?: HttpMetadata | Headers;
  readonly customMetadata?: Record<string, string>;
}

interface ByteRange {
  readonly offset?: number;
  readonly length?: number;
  readonly suffix?: number;
}

interface ListOptions {
  readonly prefix?: string;
  readonly delimiter?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly startAfter?: string;
}

const HTTP_HEADERS: ReadonlyArray<readonly [keyof HttpMetadata, string]> = [
  ["contentType", "content-type"],
  ["contentLanguage", "content-language"],
  ["contentDisposition", "content-disposition"],
  ["contentEncoding", "content-encoding"],
  ["cacheControl", "cache-control"],
];

class R2Object {
  readonly key: string;
  readonly version: string;
  readonly size: number;
  readonly etag: string;
  readonly httpEtag: string;
  readonly uploaded: Date;
  readonly httpMetadata: HttpMetadata;
  readonly customMetadata: Record<string, string>;
  readonly storageClass = "Standard";

  constructor(key: string, stored: StoredObject) {
    this.key = key;
    this.version = stored.etag;
    this.size = stored.bytes.length;
    this.etag = stored.etag;
    this.httpEtag = `"${stored.etag}"`;
    this.uploaded = stored.uploaded;
    this.httpMetadata = { ...stored.httpMetadata };
    this.customMetadata = { ...stored.customMetadata };
  }

  writeHttpMetadata(headers: Headers): void {
    for (const [field, header] of HTTP_HEADERS) {
      const value = this.httpMetadata[field];
      if (value) headers.set(header, value);
    }
  }
}

class R2ObjectBody extends R2Object {
  readonly #response: Response;

  constructor(key: string, stored: StoredObject, bytes: Uint8Array<ArrayBuffer>) {
    super(key, stored);
    this.#response = new Response(bytes);
  }

  get body() {
    return this.#response.body;
  }
  get bodyUsed() {
    return this.#response.bodyUsed;
  }
  arrayBuffer() {
    return this.#response.arrayBuffer();
  }
  bytes() {
    return this.#response.bytes();
  }
  text() {
    return this.#response.text();
  }
  json() {
    return this.#response.json();
  }
  blob() {
    return this.#response.blob();
  }
}

export class R2Bucket implements IsolatedStore {
  #objects = new Map<string, StoredObject>();
  readonly #levels: Map<string, StoredObject>[] = [];

  push(): void {
    this.#levels.push(new Map(this.#objects));
  }

  pop(): void {
    const objects = this.#levels.pop();
    if (!objects) throw new Error("pop() without push()");
    this.#objects = objects;
  }

  [Symbol.dispose](): void {
    this.#objects.clear();
  }

  async put(key: string, value: Body, options: PutOptions = {}): Promise<R2Object> {
    const bytes = new Uint8Array(await new Response(value).arrayBuffer());
    const stored = {
      bytes,
      etag: NodeCrypto.createHash("md5").update(bytes).digest("hex"),
      uploaded: new Date(),
      httpMetadata: toHttpMetadata(options.httpMetadata),
      customMetadata: { ...options.customMetadata },
    };
    this.#objects.set(key, stored);
    return new R2Object(key, stored);
  }

  async head(key: string): Promise<R2Object | null> {
    const stored = this.#objects.get(key);
    return stored ? new R2Object(key, stored) : null;
  }

  async get(
    key: string,
    options: { readonly range?: ByteRange } = {},
  ): Promise<R2ObjectBody | null> {
    const stored = this.#objects.get(key);
    return stored ? new R2ObjectBody(key, stored, selectRange(stored.bytes, options.range)) : null;
  }

  async delete(keys: string | readonly string[]): Promise<void> {
    for (const key of typeof keys === "string" ? [keys] : keys) this.#objects.delete(key);
  }

  async list({ prefix = "", delimiter, limit = 1000, cursor, startAfter }: ListOptions = {}) {
    const after = cursor ? Buffer.from(cursor, "base64").toString() : (startAfter ?? "");
    const objects: R2Object[] = [];
    const groups = new Set<string>();
    let last = "";
    let truncated = false;
    for (const [key, stored] of [...this.#objects].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (!key.startsWith(prefix) || key <= after) continue;
      const group = groupOf(key, prefix, delimiter);
      const isListed = group !== null && (groups.has(group) || after.startsWith(group));
      if (!isListed) {
        if (objects.length + groups.size >= limit) {
          truncated = true;
          break;
        }
        if (group === null) objects.push(new R2Object(key, stored));
        else groups.add(group);
      }
      last = key;
    }
    return {
      objects,
      delimitedPrefixes: [...groups],
      truncated,
      ...(truncated && { cursor: Buffer.from(last).toString("base64") }),
    };
  }
}

/** The part of a key up to the next delimiter, which list() reports once for all keys below it. */
function groupOf(key: string, prefix: string, delimiter: string | undefined): string | null {
  if (!delimiter) return null;
  const end = key.indexOf(delimiter, prefix.length);
  return end < 0 ? null : key.slice(0, end + delimiter.length);
}

function toHttpMetadata(source: HttpMetadata | Headers | undefined): HttpMetadata {
  if (!(source instanceof Headers)) return { ...source };
  return Object.fromEntries(
    HTTP_HEADERS.flatMap(([field, header]) => {
      const value = source.get(header);
      return value === null ? [] : [[field, value]];
    }),
  );
}

function selectRange(bytes: Uint8Array<ArrayBuffer>, range: ByteRange | undefined) {
  if (!range) return bytes;
  if (range.suffix !== undefined) return bytes.slice(Math.max(0, bytes.length - range.suffix));
  const start = range.offset ?? 0;
  return bytes.slice(start, range.length === undefined ? undefined : start + range.length);
}
