import { ProjectError } from "#shared/errors";
import type { D1Database } from "#workers-runtime/d1/database";
import { durableObjectHelpers } from "#workers-runtime/durableObjects/durableObjects";
import { readRpcProperty, WorkerEntrypoint } from "#workers-runtime/entrypoints";
import { ExecutionContext } from "#workers-runtime/executionContext";
import {
  finishBatch,
  getQueueResult,
  MessageBatch,
  type MessageInit,
  type QueueResult,
} from "#workers-runtime/messageBatch";
import { createStub, toRpcValue, transfer } from "#workers-runtime/rpc";

interface D1Migration {
  readonly name: string;
  readonly queries: readonly string[];
}

/** Applies the migrations that the database does not have yet, as the original does. */
async function applyD1Migrations(
  database: D1Database,
  migrations: readonly D1Migration[],
  table = "d1_migrations",
): Promise<void> {
  const columns = [
    "id INTEGER PRIMARY KEY AUTOINCREMENT",
    "name TEXT UNIQUE",
    "applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL",
  ];
  await database.prepare(`CREATE TABLE IF NOT EXISTS ${table} (${columns.join(", ")});`).run();
  const { results } = await database.prepare(`SELECT name FROM ${table};`).all();
  const applied = new Set(results.map(({ name }) => name));
  const insert = database.prepare(`INSERT INTO ${table} (name) VALUES (?);`);
  for (const { name, queries } of migrations) {
    if (applied.has(name)) continue;
    await database.batch([...queries.map((sql) => database.prepare(sql)), insert.bind(name)]);
  }
}

interface ScheduledOptions {
  readonly scheduledTime?: Date | number;
  readonly cron?: string;
}

class ScheduledController {
  readonly scheduledTime: number;
  readonly cron: string;

  constructor({ scheduledTime = Date.now(), cron = "" }: ScheduledOptions = {}) {
    this.scheduledTime = Number(scheduledTime);
    this.cron = String(cron);
  }

  noRetry(): void {}
}

/** The Worker of the project: the default export of its main file, an object or a class. */
export class MainWorker {
  readonly #env: object;
  readonly #load: () => Promise<unknown>;

  constructor(env: object, load: () => Promise<unknown>) {
    this.#env = env;
    this.#load = load;
  }

  /** Runs a handler such as `fetch`. */
  async handle(name: string, event: unknown, context: ExecutionContext): Promise<unknown> {
    const worker = await this.#defaultExport();
    const isClass = typeof worker === "function";
    const instance = isClass ? this.#createInstance(worker, context) : Object(worker);
    const handler: unknown = Reflect.get(instance, name);
    if (typeof handler !== "function") {
      throw new ProjectError(`the default export of the Worker has no ${name}()`);
    }
    return isClass
      ? handler.call(instance, event)
      : handler.call(instance, event, this.#env, context);
  }

  async handleQueue(queue: string, messages: readonly MessageInit[]): Promise<QueueResult> {
    const batch = new MessageBatch(queue, messages);
    const context = new ExecutionContext();
    await this.handle("queue", batch, context);
    return finishBatch(batch, context);
  }

  async readRpcProperty(key: string): Promise<{ instance: object; value: unknown }> {
    const worker = await this.#defaultExport();
    if (typeof worker !== "function") {
      throw new TypeError("Expected default export to be a subclass of `WorkerEntrypoint` for RPC");
    }
    const instance = this.#createInstance(worker, new ExecutionContext());
    return { instance, value: readRpcProperty(instance, key) };
  }

  #createInstance(Class: Function, context: ExecutionContext): object {
    const instance: unknown = Reflect.construct(Class, [context, this.#env]);
    if (instance instanceof WorkerEntrypoint) return instance;
    throw new TypeError("Expected default export to be a subclass of `WorkerEntrypoint`");
  }

  async #defaultExport(): Promise<unknown> {
    return Object(await this.#load()).default;
  }
}

/** The binding of a test to the Worker of its project. */
function createSelf(worker: MainWorker): object {
  class Fetcher {
    async fetch(...args: ConstructorParameters<typeof Request>): Promise<unknown> {
      const context = new ExecutionContext();
      const response = await worker.handle("fetch", new Request(...args), context);
      await context.settle();
      return response;
    }

    async queue(queue: string, messages: readonly MessageInit[]): Promise<QueueResult> {
      return worker.handleQueue(queue, messages);
    }

    async scheduled(options?: ScheduledOptions) {
      const context = new ExecutionContext();
      await worker.handle("scheduled", new ScheduledController(options), context);
      await context.settle();
      return { outcome: "ok", noRetry: false };
    }
  }
  return createStub(Fetcher, (key) => ({
    read: () => transfer(async () => (await worker.readRpcProperty(key)).value),
    call: (args) => {
      const copies = args.map((arg) => toRpcValue(arg));
      return transfer(async () => {
        const { instance, value } = await worker.readRpcProperty(key);
        if (typeof value !== "function") {
          throw new TypeError(`${JSON.stringify(key)} is not a function.`);
        }
        return value.apply(instance, copies) as unknown;
      });
    },
  }));
}

/** The module `cloudflare:test`, as vitest-pool-workers gives it to a test file. */
export const createCloudflareTest = (env: object, worker: MainWorker) => ({
  env,
  SELF: createSelf(worker),
  applyD1Migrations,
  createExecutionContext: () => new ExecutionContext(),
  waitOnExecutionContext: (context: ExecutionContext) => context.settle(),
  createScheduledController: (options?: ScheduledOptions) => new ScheduledController(options),
  createMessageBatch: (queue: string, messages: readonly MessageInit[]) =>
    new MessageBatch(queue, messages),
  getQueueResult,
  ...durableObjectHelpers,
});
