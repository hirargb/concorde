/** A class whose instances stay on their side of an RPC call. The caller gets a stub. */
export class RpcTarget {}

type Methods = Readonly<Record<string | symbol, unknown>>;

const BUILT_IN_ERRORS: Readonly<Record<string, ErrorConstructor>> = {
  Error,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
};
/** Objects that an RPC call can carry although structuredClone() refuses them. */
const CARRIED = [Request, Response, Headers, ReadableStream, WritableStream, TransformStream];

const stubs = new WeakSet<object>();

/** Marks an object that is already a stub, so an RPC call gives it to the other side as it is. */
export function asStub<T extends object>(stub: T): T {
  stubs.add(stub);
  return stub;
}

/** The copy of a value that the other side of an RPC call receives. */
export function toRpcValue(value: unknown, seen = new Map<unknown, unknown>()): unknown {
  if (typeof value === "function") {
    if (stubs.has(value)) return value;
    return asStub(async (...args: unknown[]) =>
      transfer(() => value(...args.map((arg) => toRpcValue(arg)))),
    );
  }
  if (typeof value !== "object" || value === null) return structuredClone(value);
  const known = seen.get(value);
  if (known) return known;
  if (stubs.has(value) || CARRIED.some((type) => value instanceof type)) return value;
  if (value instanceof RpcTarget) return createTargetStub(value);
  if (value instanceof Error) return toRemoteError(value, { isThrown: false });

  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(toRpcValue(item, seen));
    return copy;
  }
  if (value instanceof Map) {
    const copy = new Map<unknown, unknown>();
    seen.set(value, copy);
    for (const [key, item] of value) copy.set(toRpcValue(key, seen), toRpcValue(item, seen));
    return copy;
  }
  if (value instanceof Set) {
    const copy = new Set<unknown>();
    seen.set(value, copy);
    for (const item of value) copy.add(toRpcValue(item, seen));
    return copy;
  }
  if (Object.getPrototypeOf(value) === Object.prototype) {
    const copy: Record<string, unknown> = {};
    seen.set(value, copy);
    for (const [key, item] of Object.entries(value)) copy[key] = toRpcValue(item, seen);
    return copy;
  }
  // Dates, buffers and expressions are fine. structuredClone() would only drop the class of others.
  const copy: object = structuredClone(value);
  if (Object.getPrototypeOf(copy) !== Object.prototype) return copy;
  const name = Object(value).constructor?.name ?? "Object";
  throw new DOMException(
    `Could not serialize object of type "${name}". This type does not support serialization.`,
    "DataCloneError",
  );
}

/** Runs one side of a call, and gives its result or its error to the other side. */
export async function transfer(work: () => unknown): Promise<unknown> {
  let result: unknown;
  try {
    result = await work();
  } catch (error) {
    throw toRemoteError(error, { isThrown: true });
  }
  return toRpcValue(result);
}

/** Only the built-in classes survive the way. A class of the project becomes an Error. */
export function toRemoteError(error: unknown, { isThrown }: { readonly isThrown: boolean }): Error {
  if (error instanceof Error && "durableObjectReset" in error) {
    return Object.assign(new Error(error.message), { durableObjectReset: true });
  }
  let copy: Error;
  if (error instanceof DOMException) {
    copy = new DOMException(error.message, error.name);
  } else if (error instanceof Error) {
    const Class = BUILT_IN_ERRORS[error.name];
    copy = Class ? new Class(error.message) : new Error(isThrown ? String(error) : error.message);
  } else {
    const isObject = typeof error === "object" && error !== null;
    copy = new Error(isObject ? `#<${error.constructor?.name ?? "Object"}>` : String(error));
  }
  if (error instanceof Error && error.stack) {
    Object.defineProperty(copy, "stack", {
      value: error.stack,
      configurable: true,
      writable: true,
    });
  }
  return isThrown ? Object.assign(copy, { remote: true }) : copy;
}

/**
 * A property on the other side. Awaiting it reads the property, calling it calls the method, and
 * a property of it is read there too, before the first answer is back.
 */
export function createRpcProperty(
  read: () => Promise<unknown>,
  call: (args: readonly unknown[]) => Promise<unknown>,
): object {
  let value: Promise<unknown> | null = null;
  const target = () => {};
  return new Proxy(target, {
    apply: (_target, _self, args: unknown[]) => createRpcResult(call(args)),
    get: (_target, key) => {
      if (key === "then" || key === "catch" || key === "finally") {
        value ??= read();
        return Reflect.get(value, key).bind(value);
      }
      if (typeof key === "symbol") return Reflect.get(target, key);
      return propertyOfResult((value ??= read()), key);
    },
  });
}

function createRpcResult(result: Promise<unknown>): object {
  return new Proxy(result, {
    get: (_target, key) => {
      const own: unknown = Reflect.get(result, key);
      if (typeof own === "function") return own.bind(result);
      return typeof key === "symbol" ? own : propertyOfResult(result, key);
    },
  });
}

function propertyOfResult(result: Promise<unknown>, key: string): object {
  // The caller may use only the property, so the result itself must not count as unhandled.
  result.catch(() => {});
  return createRpcProperty(
    async () => Object(await result)[key],
    async (args) => {
      const owner = Object(await result);
      return owner[key](...args);
    },
  );
}

function createTargetStub(target: RpcTarget): object {
  const methods: Methods = Object(target);
  const missing = (key: string) =>
    new TypeError(`The RPC receiver does not implement the method "${key}".`);
  const read = (key: string) => {
    // Only what the class defines is visible, and not the fields of the instance.
    if (Object.hasOwn(target, key) || !(key in target)) throw missing(key);
    return methods[key];
  };
  return createStub(class RpcStub {}, (key) => ({
    read: () => transfer(() => read(key)),
    call: (args) => {
      const copies = args.map((arg) => toRpcValue(arg));
      return transfer(() => {
        const method = read(key);
        if (typeof method !== "function") throw new TypeError(`"${key}" is not a function.`);
        return method.apply(target, copies);
      });
    },
  }));
}

interface RpcAccess {
  readonly read: () => Promise<unknown>;
  readonly call: (args: readonly unknown[]) => Promise<unknown>;
}

/** An object whose unknown properties are read on the other side. */
export function createStub<T extends object>(
  Class: new () => T,
  access: (key: string) => RpcAccess,
): T {
  const stub = new Class();
  if (!(Symbol.dispose in stub)) Object.assign(stub, { [Symbol.dispose]: () => {} });
  return asStub(
    new Proxy(stub, {
      has: () => true,
      get: (target, key, receiver) => {
        if (typeof key === "symbol" || key === "then" || key in target) {
          return Reflect.get(target, key, receiver);
        }
        const { read, call } = access(key);
        return createRpcProperty(read, call);
      },
    }),
  );
}
