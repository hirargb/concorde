import type { IsolatedStore } from "#shared/isolatedStore";

interface CachedResponse {
  readonly status: number;
  readonly headers: readonly (readonly [string, string])[];
  readonly bytes: Uint8Array<ArrayBuffer>;
  /** In milliseconds since 1970. */
  readonly staleAt: number;
}

interface MatchOptions {
  readonly ignoreMethod?: boolean;
}

/** The answers that a cache may keep without being told so, as RFC 9111 defines them. */
const CACHEABLE = new Set([200, 203, 204, 300, 301, 308, 404, 405, 410, 414, 501]);
const NOT_KEPT = /(?:^|[\s,])(?:no-store|no-cache|private)\b/i;
/** Without an explicit time, a cache may keep a file for a tenth of its age. */
const HEURISTIC = 0.1;

type Entries = Map<string, CachedResponse>;

/** All caches of the Worker: `caches.default` and those that `caches.open()` makes. */
export class CacheStorage implements IsolatedStore {
  readonly #now: () => number;
  #caches = new Map<string, Entries>();
  readonly #levels: Map<string, Entries>[] = [];
  readonly default: Cache;

  constructor(now: () => number) {
    this.#now = now;
    this.default = this.#create("");
  }

  async open(name: string): Promise<Cache> {
    return this.#create(`named:${name}`);
  }

  push(): void {
    this.#levels.push(
      new Map([...this.#caches].map(([name, entries]) => [name, new Map(entries)])),
    );
  }

  pop(): void {
    const caches = this.#levels.pop();
    if (!caches) throw new Error("pop() without push()");
    this.#caches = caches;
  }

  [Symbol.dispose](): void {
    this.#caches.clear();
  }

  #create(name: string): Cache {
    return new Cache(this.#now, () => {
      const entries = this.#caches.get(name) ?? new Map<string, CachedResponse>();
      this.#caches.set(name, entries);
      return entries;
    });
  }
}

class Cache {
  readonly #now: () => number;
  readonly #entries: () => Entries;

  constructor(now: () => number, entries: () => Entries) {
    this.#now = now;
    this.#entries = entries;
  }

  async put(input: string | URL | Request, response: Response): Promise<void> {
    const request = new Request(input);
    if (request.method !== "GET") {
      throw new TypeError("Cannot cache response to non-GET request.");
    }
    if (response.status === 206) {
      const reason = "a range request (206 Partial Content)";
      throw new TypeError(`Cannot cache response to ${reason}.`);
    }
    if (response.headers.get("vary")?.includes("*")) {
      throw new TypeError("Cannot cache response with 'Vary: *' header.");
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    const lifetime = lifetimeOf(response, this.#now());
    if (lifetime <= 0) return;
    this.#entries().set(keyOf(request), {
      status: response.status,
      headers: [...response.headers],
      bytes,
      staleAt: this.#now() + lifetime,
    });
  }

  async match(
    input: string | URL | Request,
    { ignoreMethod = false }: MatchOptions = {},
  ): Promise<Response | undefined> {
    const request = new Request(input);
    if (request.method !== "GET" && !ignoreMethod) return undefined;
    const cached = this.#entries().get(keyOf(request));
    if (!cached || cached.staleAt <= this.#now()) return undefined;
    const headers = new Headers(
      cached.headers.map(([name, value]): [string, string] => [name, value]),
    );
    headers.set("CF-Cache-Status", "HIT");

    const etag = headers.get("etag");
    if (etag !== null && request.headers.get("if-none-match") === etag) {
      return new Response(null, { status: 304, headers });
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("range") ?? "");
    if (range) {
      const start = Number(range[1]);
      const end = range[2]
        ? Math.min(Number(range[2]) + 1, cached.bytes.length)
        : cached.bytes.length;
      headers.set("Content-Range", `bytes ${start}-${end - 1}/${cached.bytes.length}`);
      return new Response(cached.bytes.slice(start, end), { status: 206, headers });
    }
    const hasBody = cached.status !== 204;
    return new Response(hasBody ? cached.bytes.slice() : null, { status: cached.status, headers });
  }

  async delete(
    input: string | URL | Request,
    { ignoreMethod = false }: MatchOptions = {},
  ): Promise<boolean> {
    const request = new Request(input);
    if (request.method !== "GET" && !ignoreMethod) return false;
    return this.#entries().delete(keyOf(request));
  }
}

function keyOf({ url }: Request): string {
  const key = new URL(url);
  key.hash = "";
  return key.href;
}

function lifetimeOf({ status, headers }: Response, now: number): number {
  const control = headers.get("cache-control") ?? "";
  if (NOT_KEPT.test(control) || headers.has("set-cookie")) return 0;
  const seconds = /s-maxage=(\d+)/i.exec(control)?.[1] ?? /max-age=(\d+)/i.exec(control)?.[1];
  if (seconds !== undefined) return CACHEABLE.has(status) ? Number(seconds) * 1_000 : 0;
  if (!CACHEABLE.has(status)) return 0;
  const expires = headers.get("expires");
  if (expires !== null) return (Date.parse(expires) || 0) - now;
  const modified = Date.parse(headers.get("last-modified") ?? "");
  return Number.isNaN(modified) ? 0 : (now - modified) * HEURISTIC;
}
