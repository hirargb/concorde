import type { VirtualClock } from "../virtualClock.ts";
import { createDate } from "../virtualDate.ts";
import type { Collector, Timeouts } from "./collector.ts";
import type { SpyLibrary } from "./libraries.ts";

/** The part of vitest's `vi` that needs no module mocks and no fake timers other than Date. */
export function createVi(spies: SpyLibrary, clock: VirtualClock, collector: Collector) {
  let fixedTime: number | null = null;

  const vi = {
    fn: spies.fn,
    spyOn: spies.spyOn,
    isMockFunction: spies.isMockFunction,
    mocked: <T>(value: T) => value,

    restoreAllMocks() {
      for (const mock of spies.mocks) mock.mockRestore();
      return vi;
    },
    resetAllMocks() {
      for (const mock of spies.mocks) mock.mockReset();
      return vi;
    },
    clearAllMocks() {
      for (const mock of spies.mocks) mock.mockClear();
      return vi;
    },

    setSystemTime(time: string | number | Date) {
      const wasFixed = fixedTime !== null;
      fixedTime = new Date(time).getTime();
      if (!wasFixed) globalThis.Date = createDate(() => fixedTime ?? clock.Date.now());
      return vi;
    },
    useFakeTimers(options?: { readonly toFake?: readonly string[]; readonly now?: number | Date }) {
      if (!options?.toFake?.length || options.toFake.some((name) => name !== "Date")) {
        throw new Error("only vi.useFakeTimers({ toFake: ['Date'] }) is supported");
      }
      return vi.setSystemTime(options.now ?? Date.now());
    },
    useRealTimers() {
      fixedTime = null;
      globalThis.Date = clock.Date;
      return vi;
    },

    setConfig(timeouts: Partial<Timeouts>) {
      collector.setTimeouts(timeouts);
    },
  };
  return vi;
}
