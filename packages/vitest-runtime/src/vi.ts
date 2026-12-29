import type { MockOptions } from "#project/config";
import { realTime } from "#virtual-time/virtualClock";
import { createDate } from "#virtual-time/virtualDate";

import type { Collector, Timeouts } from "./collector.ts";
import { FakeTimers, type FakeTimersOptions } from "./fakeTimers.ts";
import type { SpyLibrary } from "./libraries.ts";
import { Stubs } from "./stubs.ts";

interface WaitOptions {
  readonly timeout?: number;
  readonly interval?: number;
}

/** The part of vitest's `vi` that needs no module mocks. */
export function createVi(spies: SpyLibrary, collector: Collector, resetModules: () => void) {
  // The timer of the platform, which is virtual for a Worker, and not one that the test sets later.
  const { setTimeout } = globalThis;
  const globals = new Stubs(globalThis);
  const environment = new Stubs(process.env);
  let timers: FakeTimers | null = null;
  /** The Date that setSystemTime replaced without fake timers. */
  let replacedDate: DateConstructor | null = null;

  const activeTimers = () => {
    if (timers) return timers;
    throw new Error("Timers are not mocked. Try calling vi.useFakeTimers() first.");
  };

  /** Calls back until it gives a result, on the time of the platform or on the fake time. */
  const poll = async <T>(
    attempt: () => Promise<{ readonly value: T } | null>,
    options: WaitOptions | number = {},
    onTimeout: () => unknown,
  ): Promise<T> => {
    const { timeout = 1_000, interval = 50 } =
      typeof options === "number" ? { timeout: options } : options;
    for (let waited = 0; ; waited += interval) {
      const result = await attempt();
      if (result) return result.value;
      if (waited >= timeout) throw onTimeout();
      if (timers) await timers.advanceByAsync(interval);
      else await new Promise((resolve) => setTimeout(resolve, interval));
    }
  };

  const vi = {
    fn: spies.fn,
    spyOn: spies.spyOn,
    isMockFunction: spies.isMockFunction,
    mocked: <T>(value: T) => value,
    resetModules() {
      resetModules();
      return vi;
    },

    restoreAllMocks() {
      spies.restoreAllMocks();
      return vi;
    },
    resetAllMocks() {
      spies.resetAllMocks();
      return vi;
    },
    clearAllMocks() {
      spies.clearAllMocks();
      return vi;
    },

    stubGlobal(name: string, value: unknown) {
      globals.set(name, value);
      return vi;
    },
    unstubAllGlobals() {
      globals.restore();
      return vi;
    },
    stubEnv(name: string, value: string | boolean | undefined) {
      environment.set(name, typeof value === "boolean" ? (value ? "1" : "") : value);
      return vi;
    },
    unstubAllEnvs() {
      environment.restore();
      return vi;
    },

    useFakeTimers(options?: FakeTimersOptions) {
      vi.useRealTimers();
      timers = new FakeTimers(options);
      return vi;
    },
    useRealTimers() {
      timers?.uninstall();
      timers = null;
      if (replacedDate) globalThis.Date = replacedDate;
      replacedDate = null;
      return vi;
    },
    isFakeTimers: () => timers !== null,
    setSystemTime(time: string | number | Date) {
      const now = new Date(time).getTime();
      if (timers) {
        timers.setSystemTime(now);
      } else {
        replacedDate ??= globalThis.Date;
        globalThis.Date = createDate(() => now);
      }
      return vi;
    },
    getMockedSystemTime: () => (timers || replacedDate ? new Date() : null),
    getRealSystemTime: () => realTime.dateNow(),
    getTimerCount: () => activeTimers().count,
    clearAllTimers() {
      activeTimers().clear();
      return vi;
    },
    advanceTimersByTime(ms: number) {
      activeTimers().advanceBy(ms);
      return vi;
    },
    async advanceTimersByTimeAsync(ms: number) {
      await activeTimers().advanceByAsync(ms);
      return vi;
    },
    advanceTimersToNextTimer() {
      activeTimers().advanceToNext();
      return vi;
    },
    async advanceTimersToNextTimerAsync() {
      await activeTimers().advanceToNextAsync();
      return vi;
    },
    runAllTimers() {
      activeTimers().runAll();
      return vi;
    },
    async runAllTimersAsync() {
      await activeTimers().runAllAsync();
      return vi;
    },
    runOnlyPendingTimers() {
      activeTimers().runPending();
      return vi;
    },
    async runOnlyPendingTimersAsync() {
      await activeTimers().runPendingAsync();
      return vi;
    },

    waitFor<T>(callback: () => T | Promise<T>, options?: WaitOptions | number) {
      let lastError: unknown;
      const attempt = async () => {
        try {
          return { value: await callback() };
        } catch (error) {
          lastError = error;
          return null;
        }
      };
      return poll(attempt, options, () => lastError);
    },
    waitUntil<T>(callback: () => T | Promise<T>, options?: WaitOptions | number) {
      const attempt = async () => {
        const value = await callback();
        return value ? { value } : null;
      };
      return poll(attempt, options, () => new Error("Timed out in waitUntil!"));
    },

    setConfig(timeouts: Partial<Timeouts>) {
      collector.setTimeouts(timeouts);
    },
  };

  return {
    vi,
    /** Applies the mock options of the config before each test. */
    beforeTest({ clearMocks, mockReset, restoreMocks, unstubEnvs, unstubGlobals }: MockOptions) {
      if (restoreMocks) vi.restoreAllMocks();
      if (mockReset) vi.resetAllMocks();
      if (clearMocks) vi.clearAllMocks();
      if (unstubEnvs) vi.unstubAllEnvs();
      if (unstubGlobals) vi.unstubAllGlobals();
    },
    dispose() {
      vi.useRealTimers();
      spies.forgetAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    },
  };
}
