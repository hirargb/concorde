import { installSmallCrypto } from "./smallCrypto.ts";
import { createDate } from "./virtualDate.ts";

/** The real timers, for the harness itself. */
export const realTime = {
  now: performance.now.bind(performance),
  dateNow: Date.now,
  setImmediate: globalThis.setImmediate,
  setInterval: globalThis.setInterval,
  clearImmediate: globalThis.clearImmediate,
  clearInterval: globalThis.clearInterval,
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
};

type Callback = (...args: unknown[]) => void;

interface Timer {
  readonly id: number;
  readonly run: () => void;
  readonly interval: number | null;
  at: number;
}

/** Turns of the event loop without new work before the clock may jump. */
const QUIET_TURNS = 4;
const QUIET_MS = 1;
/** Compression runs outside JavaScript and gives no promise to track, so it gets more time. */
const QUIET_MS_WITH_STREAMS = 40;

/**
 * Timers that nobody waits for. A timer still fires after all work that can run before it, but when
 * the process has nothing else to do, the clock jumps to the next timer.
 */
export class VirtualClock {
  readonly #realDateNow = Date.now;
  #timers = new Map<number, Timer>();
  #lastId = 0;
  #skippedMs = 0;
  #nativeCalls = 0;
  #quietMs = QUIET_MS;
  #isWatching = false;
  /** Changes at reset(), so that a watcher of the previous test file stops. */
  #generation = 0;
  #date = this.#createDate();

  /** The Date of the current test file. */
  get Date(): DateConstructor {
    return this.#date;
  }

  get skippedMs(): number {
    return this.#skippedMs;
  }

  install(): void {
    const noteStream = () => {
      this.#quietMs = QUIET_MS_WITH_STREAMS;
    };
    const NativeCompression = CompressionStream;
    const NativeDecompression = DecompressionStream;
    installSmallCrypto((work) => this.#track(work));
    performance.now = () => this.#now();
    Object.assign(globalThis, {
      Date: this.#date,
      setTimeout: (callback: Callback, ms?: number, ...args: unknown[]) =>
        this.#schedule(callback, ms, args, false),
      setInterval: (callback: Callback, ms?: number, ...args: unknown[]) =>
        this.#schedule(callback, ms, args, true),
      clearTimeout: (id: unknown) => this.#timers.delete(Number(id)),
      clearInterval: (id: unknown) => this.#timers.delete(Number(id)),
      CompressionStream: class extends NativeCompression {
        constructor(...args: ConstructorParameters<typeof NativeCompression>) {
          super(...args);
          noteStream();
        }
      },
      DecompressionStream: class extends NativeDecompression {
        constructor(...args: ConstructorParameters<typeof NativeDecompression>) {
          super(...args);
          noteStream();
        }
      },
    });
  }

  /** The time of day, in milliseconds since 1970. */
  now(): number {
    return this.#realDateNow() + this.#skippedMs;
  }

  advance(ms: number): void {
    this.#skippedMs += ms;
  }

  reset(): void {
    this.#timers = new Map();
    this.#skippedMs = 0;
    this.#nativeCalls = 0;
    this.#quietMs = QUIET_MS;
    this.#isWatching = false;
    this.#generation++;
    this.#date = this.#createDate();
    globalThis.Date = this.#date;
  }

  #createDate(): DateConstructor {
    return createDate(() => this.now());
  }

  #now(): number {
    return realTime.now() + this.#skippedMs;
  }

  #track<T>(work: Promise<T>): Promise<T> {
    const generation = this.#generation;
    this.#nativeCalls++;
    const finish = () => {
      if (generation === this.#generation) this.#nativeCalls--;
    };
    work.then(finish, finish);
    return work;
  }

  #schedule(callback: Callback, ms: unknown, args: unknown[], repeats: boolean): number {
    const delay = Math.max(0, Number(ms) || 0);
    const timer: Timer = {
      id: ++this.#lastId,
      run: () => callback(...args),
      interval: repeats ? Math.max(1, delay) : null,
      at: this.#now() + delay,
    };
    this.#timers.set(timer.id, timer);
    this.#watch();
    return timer.id;
  }

  #next(): Timer | null {
    let next: Timer | null = null;
    for (const timer of this.#timers.values()) if (!next || timer.at < next.at) next = timer;
    return next;
  }

  #watch(): void {
    if (this.#isWatching) return;
    this.#isWatching = true;
    const generation = this.#generation;
    let quietTurns = 0;
    let quietSince = realTime.now();
    let seenId = this.#lastId;
    const restart = () => {
      quietTurns = 0;
      quietSince = realTime.now();
      seenId = this.#lastId;
    };

    const look = () => {
      if (generation !== this.#generation) return;
      const timer = this.#next();
      if (!timer) {
        this.#isWatching = false;
        return;
      }
      if (this.#nativeCalls > 0 || seenId !== this.#lastId) restart();
      quietTurns++;
      const isQuiet = quietTurns >= QUIET_TURNS && realTime.now() - quietSince >= this.#quietMs;
      const early = timer.at - this.#now();
      if (early > 0 && !isQuiet) {
        realTime.setImmediate(look);
        return;
      }
      if (early > 0) this.advance(early);
      restart();
      try {
        this.#fire(timer);
      } finally {
        realTime.setImmediate(look);
      }
    };
    realTime.setImmediate(look);
  }

  #fire(timer: Timer): void {
    if (timer.interval === null) this.#timers.delete(timer.id);
    else timer.at = this.#now() + timer.interval;
    timer.run();
  }
}
