import { ProjectError } from "../../errors.ts";
import type { IsolatedStore } from "../../isolatedStore.ts";
import { DurableObject as BaseClass, readRpcProperty } from "../entrypoints.ts";
import { createStub, toRemoteError, toRpcValue, transfer } from "../rpc.ts";
import { type DurableObjectState, type ObjectEnvironment, ObjectHost } from "./objectHost.ts";
import { createId, DurableObjectId, idFromName, idFromString } from "./objectId.ts";

export interface DurableObjectClass {
  readonly className: string;
  readonly hasSql: boolean;
}

export interface MainModule {
  /** The path, for the messages of errors. */
  readonly file: string;
  readonly load: () => Promise<unknown>;
}

type FetchArguments = ConstructorParameters<typeof Request>;

/** These belong to the runtime, so a caller cannot use them as methods. */
const RESERVED = ["alarm", "webSocketMessage", "webSocketClose", "webSocketError"];

const classes = new WeakMap<object, ClassObjects>();

/** All objects of one class, by the text of their ID. */
class ClassObjects {
  readonly name: string;
  readonly label: string;
  readonly #hasSql: boolean;
  readonly #environment: ObjectEnvironment;
  readonly objects = new Map<string, ObjectHost>();
  readonly #levels: Set<string>[] = [];

  constructor(
    { className, hasSql }: DurableObjectClass,
    mainFile: string,
    environment: ObjectEnvironment,
  ) {
    this.name = className;
    this.label = `${className} exported by ${mainFile}`;
    this.#hasSql = hasSql;
    this.#environment = environment;
  }

  find(id: DurableObjectId): ObjectHost {
    const key = id.toString();
    const known = this.objects.get(key);
    if (known) return known;
    // Inside the object, the ID does not know the name.
    const host = new ObjectHost(new DurableObjectId(key), this.#hasSql, this.#environment);
    this.objects.set(key, host);
    return host;
  }

  push(): void {
    this.#levels.push(new Set(this.objects.keys()));
    for (const host of this.objects.values()) {
      host.evict();
      host.data.push();
    }
  }

  pop(): void {
    const before = this.#levels.pop();
    if (!before) throw new Error("pop() without push()");
    for (const [key, host] of this.objects) {
      host.evict();
      if (before.has(key)) {
        host.data.undo();
      } else {
        host[Symbol.dispose]();
        this.objects.delete(key);
      }
    }
  }

  [Symbol.dispose](): void {
    for (const host of this.objects.values()) host[Symbol.dispose]();
    this.objects.clear();
  }
}

/** The binding of a class. */
export class DurableObjectNamespace {
  constructor(objects: ClassObjects) {
    classes.set(this, objects);
  }

  newUniqueId(): DurableObjectId {
    return createId(classOf(this).name);
  }

  idFromName(name: string): DurableObjectId {
    return idFromName(classOf(this).name, String(name));
  }

  idFromString(text: string): DurableObjectId {
    return idFromString(classOf(this).name, String(text));
  }

  get(id: DurableObjectId): object {
    return createObjectStub(classOf(this), id);
  }

  getByName(name: string): object {
    return this.get(this.idFromName(name));
  }

  jurisdiction(): DurableObjectNamespace {
    return this;
  }
}

function classOf(namespace: unknown): ClassObjects {
  const objects = classes.get(Object(namespace));
  if (objects) return objects;
  throw new TypeError(
    "Failed to execute 'listDurableObjectIds': parameter 1 is not of type 'DurableObjectNamespace'.",
  );
}

function createObjectStub(objects: ClassObjects, id: DurableObjectId): object {
  // Isolation may remove the object between two calls, so each call looks it up again.
  const find = () => objects.find(id);
  class DurableObject {
    readonly [Symbol.toStringTag] = "DurableObject";
    readonly id = id;
    readonly name = id.name;

    async fetch(...args: FetchArguments): Promise<Response> {
      const request = new Request(...args);
      return find()
        .deliver((instance) => fetchFrom(instance, request, objects.label))
        .catch((error: unknown) => {
          throw toRemoteError(error, { isThrown: true });
        });
    }
  }
  const stub = createStub(DurableObject, (key) => {
    const read = (instance: object) => {
      if (RESERVED.includes(key)) {
        throw new TypeError(`'${key}' is a reserved method and cannot be called over RPC.`);
      }
      if (!(instance instanceof BaseClass)) {
        throw new TypeError(`Expected ${objects.label} be a subclass of \`DurableObject\` for RPC`);
      }
      return readRpcProperty(instance, key);
    };
    return {
      read: () => transfer(() => find().deliver((instance) => read(instance))),
      call: async (args) => {
        const copies = args.map((arg) => toRpcValue(arg));
        return transfer(() =>
          find().deliver((instance) => {
            const method = read(instance);
            if (typeof method !== "function") {
              throw new TypeError(`${JSON.stringify(key)} is not a function.`);
            }
            return method.apply(instance, copies) as unknown;
          }),
        );
      },
    };
  });
  stubs.set(stub, find);
  return stub;
}

const stubs = new WeakMap<object, () => ObjectHost>();

async function fetchFrom(instance: object, request: Request, label: string): Promise<Response> {
  const handler: unknown = Reflect.get(instance, "fetch");
  if (typeof handler !== "function") {
    throw new TypeError(`${label} does not define a \`fetch()\` method`);
  }
  const response: unknown = await handler.call(instance, request);
  if (response instanceof Response) return response;
  throw new TypeError("Incorrect type for Promise: the Promise did not resolve to 'Response'.");
}

function hostOf(stub: unknown, helper: string): ObjectHost {
  const find = stubs.get(Object(stub));
  if (find) return find();
  throw new TypeError(
    `Failed to execute '${helper}': parameter 1 is not of type 'DurableObjectStub'.`,
  );
}

/** The helpers of `cloudflare:test`. They reach into the object, so nothing is copied. */
export const durableObjectHelpers = {
  async runInDurableObject<T>(
    stub: unknown,
    callback: (instance: object, state: DurableObjectState) => T | Promise<T>,
  ): Promise<T> {
    return hostOf(stub, "runInDurableObject").deliver(callback);
  },

  async runDurableObjectAlarm(stub: unknown): Promise<boolean> {
    return hostOf(stub, "runDurableObjectAlarm").deliver(async (instance, { storage }) => {
      if ((await storage.getAlarm()) === null) return false;
      await storage.deleteAlarm();
      const alarm: unknown = Reflect.get(instance, "alarm");
      if (typeof alarm === "function") await alarm.call(instance);
      return true;
    });
  },

  async listDurableObjectIds(namespace: unknown): Promise<DurableObjectId[]> {
    return [...classOf(namespace).objects.keys()].sort().map((hex) => new DurableObjectId(hex));
  },
};

/** All Durable Objects of the Worker. */
export class DurableObjects implements IsolatedStore {
  readonly #classes = new Map<string, ClassObjects>();

  /** Two bindings of one class reach the same objects. */
  bind(
    { className, hasSql }: DurableObjectClass,
    main: MainModule,
    environment: Omit<ObjectEnvironment, "loadClass">,
  ): DurableObjectNamespace {
    const loadClass = async () => {
      const Class: unknown = Object(await main.load())[className];
      if (typeof Class === "function")
        return Class as Awaited<ReturnType<ObjectEnvironment["loadClass"]>>;
      throw new ProjectError(`${main.file} does not export a ${className} Durable Object`);
    };
    const objects =
      this.#classes.get(className) ??
      new ClassObjects({ className, hasSql }, main.file, { ...environment, loadClass });
    this.#classes.set(className, objects);
    return new DurableObjectNamespace(objects);
  }

  push(): void {
    for (const objects of this.#classes.values()) objects.push();
  }

  pop(): void {
    for (const objects of this.#classes.values()) objects.pop();
  }

  [Symbol.dispose](): void {
    for (const objects of this.#classes.values()) objects[Symbol.dispose]();
  }
}
