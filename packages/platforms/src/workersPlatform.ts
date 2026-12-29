import type { WorkerConfig } from "#project/workerConfig";
import type { InputTracker } from "#selection/inputs";
import type { IsolatedStore } from "#shared/isolatedStore";
import { VirtualClock } from "#virtual-time/virtualClock";
import { CacheStorage } from "#workers-runtime/cache";
import { D1Database } from "#workers-runtime/d1/database";
import type { History } from "#workers-runtime/d1/history";
import { DurableObjects } from "#workers-runtime/durableObjects/durableObjects";
import { createCloudflareWorkers } from "#workers-runtime/entrypoints";
import { KvNamespace } from "#workers-runtime/kv";
import { QueueBroker, WorkerQueue } from "#workers-runtime/queue";
import { R2Bucket } from "#workers-runtime/r2";

import { createCloudflareTest, MainWorker } from "./cloudflareTest.ts";
import { rememberGlobals } from "./globals.ts";
import { type FileScope, NO_ISOLATION, type Platform } from "./platform.ts";
import { installWorkersGlobals } from "./workersGlobals.ts";

/** A Worker in this process: its bindings are in memory, its time is virtual, it has no network. */
export class WorkersPlatform implements Platform {
  readonly #config: WorkerConfig;
  readonly #history: History;
  readonly #clock = new VirtualClock();
  readonly #restoreGlobals: () => void;
  /** The timers and the time for what runs outside the test, so a mock in the test cannot stop them. */
  readonly #host;

  constructor(config: WorkerConfig, history: History) {
    this.#config = config;
    this.#history = history;
    installWorkersGlobals();
    this.#clock.install();
    const { setTimeout, clearTimeout } = globalThis;
    this.#host = {
      setTimeout: (callback: () => void, ms: number): unknown => setTimeout(callback, ms),
      clearTimeout: (timer: unknown) => clearTimeout(Number(timer)),
      now: () => this.#clock.now(),
    };
    this.#restoreGlobals = rememberGlobals();
  }

  async open(
    _environment: string,
    loadMain: () => Promise<unknown>,
    inputs: InputTracker | null,
  ): Promise<FileScope> {
    const { vars, d1Bindings, r2Bindings, kvBindings, isolatedStorage } = this.#config;
    // Two writes never share a millisecond on D1, because each one is a round trip.
    const onWrite = () => this.#clock.advance(1);
    const stores = new Map<string, IsolatedStore>();
    for (const binding of d1Bindings) {
      stores.set(binding, new D1Database({ history: this.#history, onWrite }));
    }
    for (const binding of r2Bindings) stores.set(binding, new R2Bucket());

    for (const binding of kvBindings) stores.set(binding, new KvNamespace(this.#host.now));

    const bindings: Record<string, unknown> = { ...vars, ...Object.fromEntries(stores) };
    const env = inputs ? inputs.wrapVariables(bindings) : bindings;
    const worker = new MainWorker(env, loadMain);
    Object.assign(bindings, this.#createQueues(worker));
    const objects = new DurableObjects();
    const main = { file: this.#config.main ?? "the Worker", load: loadMain };
    for (const { binding, ...objectClass } of this.#config.durableObjects) {
      bindings[binding] = objects.bind(objectClass, main, { env, ...this.#host });
    }
    const caches = new CacheStorage(this.#host.now);
    Object.assign(globalThis, { caches });

    const isolated = [...stores.values(), objects, caches];
    return {
      isolation: isolatedStorage ? isolate(isolated) : NO_ISOLATION,
      modules: new Map<string, object>([
        ["cloudflare:test", createCloudflareTest(env, worker)],
        ["cloudflare:workers", createCloudflareWorkers(env)],
      ]),
      close: async () => {
        this.#restoreGlobals();
        for (const store of isolated) store[Symbol.dispose]();
        this.#clock.reset();
      },
    };
  }

  #createQueues(worker: MainWorker): Readonly<Record<string, WorkerQueue>> {
    const { queueProducers, queueConsumers, hasJsonQueues } = this.#config;
    const broker = new QueueBroker(queueConsumers, {
      ...this.#host,
      dispatch: (queue, messages) => worker.handleQueue(queue, messages),
    });
    const type = hasJsonQueues ? "json" : "v8";
    return Object.fromEntries(
      queueProducers.map(({ binding, queue, delay }) => [
        binding,
        new WorkerQueue(broker, queue, type, delay),
      ]),
    );
  }
}

const isolate = (stores: readonly IsolatedStore[]) => ({
  push: (scope: Parameters<IsolatedStore["push"]>[0]) =>
    stores.forEach((store) => store.push(scope)),
  pop: () => stores.forEach((store) => store.pop()),
});
