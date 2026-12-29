import type { IsolatedStore } from "#shared/isolatedStore";

const LIMITS = { key: 512, metadata: 1_024, value: 25 * 1_024 * 1_024, list: 1_000, bulk: 100 };
/** The shortest time to live, in seconds. */
const MIN_TTL = 60;

type ValueType = "text" | "json" | "arrayBuffer" | "stream";

interface StoredValue {
  readonly bytes: Uint8Array<ArrayBuffer>;
  /** JSON, as KV stores it. */
  readonly metadata: string | null;
  /** In seconds since 1970. */
  readonly expiration: number | null;
}

interface GetOptions {
  readonly type?: ValueType;
  readonly cacheTtl?: number;
}

interface PutOptions {
  readonly expiration?: unknown;
  readonly expirationTtl?: unknown;
  readonly metadata?: unknown;
}

interface ListOptions {
  readonly prefix?: string | null;
  readonly limit?: number;
  readonly cursor?: string | null;
}

/** Workers KV in memory. The messages of the errors are those of Cloudflare's own simulator. */
export class KvNamespace implements IsolatedStore {
  readonly #now: () => number;
  #values = new Map<string, StoredValue>();
  readonly #levels: Map<string, StoredValue>[] = [];

  /** The time comes from outside, because a test may replace the global Date. */
  constructor(now: () => number) {
    this.#now = now;
  }

  push(): void {
    this.#levels.push(new Map(this.#values));
  }

  pop(): void {
    const values = this.#levels.pop();
    if (!values) throw new Error("pop() without push()");
    this.#values = values;
  }

  [Symbol.dispose](): void {
    this.#values.clear();
  }

  async get(keys: string | readonly string[], options?: ValueType | GetOptions): Promise<unknown> {
    if (Array.isArray(keys)) return this.#getMany(keys, options, ({ value }) => value);
    return (await this.#getOne(String(keys), options)).value;
  }

  async getWithMetadata(
    keys: string | readonly string[],
    options?: ValueType | GetOptions,
  ): Promise<unknown> {
    if (Array.isArray(keys)) return this.#getMany(keys, options, (entry) => entry);
    return { ...(await this.#getOne(String(keys), options)), cacheStatus: null };
  }

  async put(key: string, value: unknown, options: PutOptions = {}): Promise<void> {
    checkKey(key, "PUT");
    const expiration = this.#toExpiration(options);
    const metadata = options.metadata == null ? null : JSON.stringify(options.metadata);
    const metadataLength = metadata === null ? 0 : Buffer.byteLength(metadata);
    if (metadataLength > LIMITS.metadata) {
      const message = `Metadata length of ${metadataLength} exceeds limit of ${LIMITS.metadata}.`;
      throw failure("PUT", 413, message);
    }
    const bytes = await toBytes(value);
    if (bytes.length > LIMITS.value) {
      const message = `Value length of ${bytes.length} exceeds limit of ${LIMITS.value}.`;
      throw failure("PUT", 413, message);
    }
    this.#values.set(key, { bytes, metadata, expiration });
  }

  async delete(key: string): Promise<void> {
    checkKey(key, "DELETE");
    this.#values.delete(key);
  }

  async list({ prefix, limit, cursor }: ListOptions = {}) {
    const count = limit || LIMITS.list;
    if (count > LIMITS.list || count < 1) {
      const rule = count < 1 ? "greater than 0" : `less than ${LIMITS.list}`;
      const message = `Invalid key_count_limit of ${limit}. Please specify an integer ${rule}.`;
      throw failure("GET", 400, message);
    }
    const after = cursor ? Buffer.from(cursor, "base64").toString() : null;
    const names = [...this.#values.keys()]
      .filter((name) => name.startsWith(prefix ?? "") && (after === null || name > after))
      .filter((name) => this.#read(name) !== null)
      .sort();
    const keys = names.slice(0, count).map((name) => {
      const { expiration = null, metadata = null } = this.#read(name) ?? {};
      return {
        name,
        ...(expiration !== null && { expiration }),
        ...(metadata !== null && { metadata: JSON.parse(metadata) as unknown }),
      };
    });
    if (names.length <= count) return { keys, list_complete: true, cacheStatus: null };
    const next = Buffer.from(keys.at(-1)?.name ?? "").toString("base64");
    return { keys, list_complete: false, cursor: next, cacheStatus: null };
  }

  #read(key: string): StoredValue | null {
    const stored = this.#values.get(key);
    if (!stored) return null;
    const isExpired = stored.expiration !== null && stored.expiration * 1_000 <= this.#now();
    return isExpired ? null : stored;
  }

  async #getOne(key: string, options: ValueType | GetOptions | undefined) {
    const { type = "text", cacheTtl } =
      typeof options === "string" ? { type: options } : (options ?? {});
    checkKey(key, "GET");
    if (cacheTtl !== undefined && !(cacheTtl >= MIN_TTL)) {
      const message = `Invalid cache_ttl of ${cacheTtl}. Cache TTL must be at least ${MIN_TTL}.`;
      throw failure("GET", 400, message);
    }
    const stored = this.#read(key);
    return {
      value: stored && decode(stored.bytes, type),
      metadata: stored?.metadata ? (JSON.parse(stored.metadata) as unknown) : null,
    };
  }

  async #getMany<T>(
    keys: readonly string[],
    options: ValueType | GetOptions | undefined,
    select: (entry: { value: unknown; metadata: unknown }) => T,
  ): Promise<Map<string, T | null>> {
    if (keys.length < 1) {
      throw failure("GET_BULK", 400, "You must request a minimum of 1 key");
    }
    if (keys.length > LIMITS.bulk) {
      throw failure("GET_BULK", 400, `You can request a maximum of ${LIMITS.bulk} keys`);
    }
    const type = typeof options === "string" ? options : options?.type;
    if (type && type !== "text" && type !== "json") {
      throw failure("GET_BULK", 400, `"${type}" is not a valid type. Use "json" or "text"`);
    }
    const entries = keys.map(async (key) => {
      const entry = await this.#getOne(key, options);
      return [key, entry.value === null ? null : select(entry)] as const;
    });
    return new Map(await Promise.all(entries));
  }

  #toExpiration({ expiration, expirationTtl }: PutOptions): number | null {
    const now = Math.floor(this.#now() / 1_000);
    if (expirationTtl != null) {
      const ttl = Math.trunc(Number(expirationTtl)) || 0;
      if (ttl >= MIN_TTL) return now + ttl;
      const rule =
        ttl <= 0
          ? "Please specify integer greater than 0."
          : `Expiration TTL must be at least ${MIN_TTL}.`;
      throw failure("PUT", 400, `Invalid expiration_ttl of ${ttl}. ${rule}`);
    }
    if (expiration == null) return null;
    const time = Math.trunc(Number(expiration)) || 0;
    if (time >= now + MIN_TTL) return time;
    const rule =
      time <= now
        ? "Please specify integer greater than the current number of seconds since the UNIX epoch."
        : `Expiration times must be at least ${MIN_TTL} seconds in the future.`;
    throw failure("PUT", 400, `Invalid expiration of ${time}. ${rule}`);
  }
}

const failure = (operation: string, status: number, message: string) =>
  new Error(`KV ${operation} failed: ${status} ${message}`);

function checkKey(key: string, operation: string): void {
  if (key === "") throw new TypeError("Key name cannot be empty.");
  if (key === "." || key === "..") {
    throw new TypeError(`"${key}" is not allowed as a key name.`);
  }
  const length = Buffer.byteLength(key);
  if (length > LIMITS.key) {
    const message = `UTF-8 encoded length of ${length} exceeds key length limit of ${LIMITS.key}.`;
    throw failure(operation, 414, message);
  }
}

async function toBytes(value: unknown): Promise<Uint8Array<ArrayBuffer>> {
  if (value instanceof ReadableStream) {
    return new Uint8Array(await new Response(value).arrayBuffer());
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  if (typeof value === "object" && value !== null) {
    const kinds = "strings, ArrayBuffers, ArrayBufferViews, and ReadableStreams";
    throw new TypeError(`KV put() accepts only ${kinds} as values.`);
  }
  return new TextEncoder().encode(String(value));
}

function decode(bytes: Uint8Array<ArrayBuffer>, type: ValueType): unknown {
  switch (type) {
    case "text":
      return new TextDecoder().decode(bytes);
    case "json":
      return JSON.parse(new TextDecoder().decode(bytes));
    case "arrayBuffer":
      return bytes.slice().buffer;
    case "stream":
      return new Response(bytes.slice()).body;
    default:
      throw new TypeError(
        `Unknown response type. Possible types are "text", "arrayBuffer", "json", and "stream".`,
      );
  }
}
