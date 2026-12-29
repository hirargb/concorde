import type { D1Database } from "../d1/database.ts";
import { ProjectError } from "../errors.ts";

export interface Worker {
  fetch(request: Request, env: object, context: ExecutionContext): Promise<Response>;
}

class ExecutionContext {
  readonly props = {};
  readonly exports = {};
  readonly #pending: Promise<unknown>[] = [];

  waitUntil(work: unknown): void {
    const promise = Promise.resolve(work);
    // settle() reports the error. Without this, Node reports it first as unhandled.
    promise.catch(() => {});
    this.#pending.push(promise);
  }

  passThroughOnException(): void {}

  /** Waits for all work, also work that starts while it waits, and throws what failed. */
  async settle(): Promise<void> {
    const errors: unknown[] = [];
    while (this.#pending.length > 0) {
      for (const result of await Promise.allSettled(this.#pending.splice(0))) {
        if (result.status === "rejected") errors.push(result.reason);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors);
  }
}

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

/** The module `cloudflare:test`, as vitest-pool-workers gives it to a test file. */
export function createCloudflareTest(env: object, loadWorker: () => Promise<unknown>) {
  return {
    env,
    applyD1Migrations,
    createExecutionContext: () => new ExecutionContext(),
    waitOnExecutionContext: (context: ExecutionContext) => context.settle(),
    SELF: {
      async fetch(...args: ConstructorParameters<typeof Request>): Promise<Response> {
        const context = new ExecutionContext();
        const worker = defaultExportOf(await loadWorker());
        const response = await worker.fetch(new Request(...args), env, context);
        await context.settle();
        return response;
      },
    },
  };
}

function defaultExportOf(module: unknown): Worker {
  const worker: unknown = Object(module).default;
  if (typeof Object(worker).fetch === "function") return worker as Worker;
  throw new ProjectError("SELF needs a Worker whose default export has fetch");
}
