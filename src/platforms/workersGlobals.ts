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
