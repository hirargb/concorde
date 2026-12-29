interface Worker {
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

/** The module `cloudflare:test`, as vitest-pool-workers gives it to a test file. */
export function createCloudflareTest(env: object, loadWorker: () => Promise<{ default: Worker }>) {
  return {
    env,
    createExecutionContext: () => new ExecutionContext(),
    waitOnExecutionContext: (context: ExecutionContext) => context.settle(),
    SELF: {
      async fetch(...args: ConstructorParameters<typeof Request>): Promise<Response> {
        const context = new ExecutionContext();
        const { default: worker } = await loadWorker();
        const response = await worker.fetch(new Request(...args), env, context);
        await context.settle();
        return response;
      },
    },
  };
}
