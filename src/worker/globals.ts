/** Globals that tests replace. All others are only removed when a test added them. */
const REPLACED_BY_TESTS = [
  "fetch",
  "Date",
  "crypto",
  "caches",
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
  "Request",
  "Response",
];

type RequestArguments = ConstructorParameters<typeof Request>;

const readCf = (source: unknown): unknown =>
  typeof source === "object" && source !== null ? Reflect.get(source, "cf") : undefined;

/** The Request of workerd: it has `cf`, and a streamed body needs no `duplex`. */
class WorkersRequest extends Request {
  constructor(input: RequestArguments[0], init?: RequestArguments[1]) {
    const isStreamed = init?.body instanceof ReadableStream && !init.duplex;
    super(input, isStreamed ? { ...init, duplex: "half" } : init);
    this.#setCf(readCf(init) ?? readCf(input));
  }

  override clone(): Request {
    const copy = super.clone();
    const cf = readCf(this);
    if (cf) Object.defineProperty(copy, "cf", describeCf(cf));
    return copy;
  }

  #setCf(cf: unknown): void {
    if (cf) Object.defineProperty(this, "cf", describeCf(cf));
  }
}
Object.defineProperty(WorkersRequest, "name", { value: "Request" });

const describeCf = (value: unknown) => ({ value, enumerable: true, configurable: true });

async function blockedFetch(input: string | URL | Request): Promise<never> {
  const url = new URL(input instanceof Request ? input.url : input);
  throw new TypeError(`network is blocked in tests: ${url.origin}`);
}

export function installWorkersGlobals(): void {
  Object.assign(globalThis, { Request: WorkersRequest, fetch: blockedFetch });
}

/** Remembers the globals now. The returned function brings them back after a test file. */
export function rememberGlobals(): () => void {
  const pristine = new Map(
    Reflect.ownKeys(globalThis).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  return () => {
    for (const key of Reflect.ownKeys(globalThis)) {
      const isAdded = !pristine.has(key);
      // Node adds a few hidden globals on first use, and those cannot be deleted.
      if (isAdded && Object.getOwnPropertyDescriptor(globalThis, key)?.configurable) {
        Reflect.deleteProperty(globalThis, key);
      }
    }
    for (const key of REPLACED_BY_TESTS) {
      const descriptor = pristine.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    }
  };
}
