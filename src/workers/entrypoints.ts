import { RpcTarget } from "./rpc.ts";

/** The base class of a Durable Object, from `cloudflare:workers`. */
export class DurableObject {
  protected readonly ctx: unknown;
  protected readonly env: unknown;

  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx;
    this.env = env;
  }
}

export class WorkerEntrypoint {
  protected readonly ctx: unknown;
  protected readonly env: unknown;

  constructor(ctx: unknown, env: unknown) {
    this.ctx = ctx;
    this.env = env;
  }
}

export class WorkflowEntrypoint extends WorkerEntrypoint {}

/** The module `cloudflare:workers`. */
export const createCloudflareWorkers = (env: object) => ({
  DurableObject,
  WorkerEntrypoint,
  WorkflowEntrypoint,
  RpcTarget,
  env,
  waitUntil: (work: unknown) => void Promise.resolve(work).catch(() => {}),
});

/**
 * Reads what a class offers over RPC. Only properties and methods of the prototype count, so that a
 * field of the instance does not become public by mistake.
 */
export function readRpcProperty(instance: object, key: string): unknown {
  const Class = instance.constructor;
  if (key in Class.prototype) return Reflect.get(Class.prototype, key, instance);
  const name = JSON.stringify(key);
  if (!(key in instance)) throw new TypeError(`The RPC receiver does not implement ${name}.`);
  throw new TypeError(
    [
      `The RPC receiver's prototype does not implement ${name}, but the receiver instance does.`,
      "Only properties and methods defined on the prototype can be accessed over RPC.",
      `Ensure properties are declared like \`get ${key}() { ... }\` instead of \`${key} = ...\`,`,
      `and methods are declared like \`${key}() { ... }\` instead of \`${key} = () => { ... }\`.`,
    ].join("\n"),
  );
}
