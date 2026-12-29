import { D1Database } from "../d1/database.ts";
import type { History } from "../d1/history.ts";
import type { IsolatedStore } from "../isolatedStore.ts";
import type { WorkerConfig } from "../project/workerConfig.ts";
import { R2Bucket } from "../r2.ts";
import type { InputTracker } from "../selection/inputs.ts";
import { VirtualClock } from "../virtualClock.ts";
import { createCloudflareTest } from "./cloudflareTest.ts";
import { rememberGlobals } from "./globals.ts";
import { type FileScope, NO_ISOLATION, type Platform } from "./platform.ts";
import { installWorkersGlobals } from "./workersGlobals.ts";

/** A Worker in this process: its bindings are in memory, its time is virtual, it has no network. */
export class WorkersPlatform implements Platform {
  readonly #config: WorkerConfig;
  readonly #history: History;
  readonly #clock = new VirtualClock();
  readonly #restoreGlobals: () => void;

  constructor(config: WorkerConfig, history: History) {
    this.#config = config;
    this.#history = history;
    installWorkersGlobals();
    this.#clock.install();
    this.#restoreGlobals = rememberGlobals();
  }

  async open(
    _environment: string,
    loadMain: () => Promise<unknown>,
    inputs: InputTracker | null,
  ): Promise<FileScope> {
    const { vars, d1Bindings, r2Bindings, isolatedStorage } = this.#config;
    // Two writes never share a millisecond on D1, because each one is a round trip.
    const onWrite = () => this.#clock.advance(1);
    const stores = new Map<string, IsolatedStore>();
    for (const binding of d1Bindings) {
      stores.set(binding, new D1Database({ history: this.#history, onWrite }));
    }
    for (const binding of r2Bindings) stores.set(binding, new R2Bucket());

    const bindings = { ...vars, ...Object.fromEntries(stores) };
    const env = inputs ? inputs.wrapVariables(bindings) : bindings;
    return {
      isolation: isolatedStorage ? isolate([...stores.values()]) : NO_ISOLATION,
      modules: new Map([["cloudflare:test", createCloudflareTest(env, loadMain)]]),
      close: async () => {
        this.#restoreGlobals();
        this.#clock.reset();
        for (const store of stores.values()) store[Symbol.dispose]();
      },
    };
  }
}

const isolate = (stores: readonly IsolatedStore[]) => ({
  push: (scope: Parameters<IsolatedStore["push"]>[0]) =>
    stores.forEach((store) => store.push(scope)),
  pop: () => stores.forEach((store) => store.pop()),
});
