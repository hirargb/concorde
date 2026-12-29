import { realTime } from "#virtual-time/virtualClock";
import { createDate } from "#virtual-time/virtualDate";

type Callback = (...args: unknown[]) => void;

export interface FakeTimersOptions {
  readonly now?: number | Date;
  readonly toFake?: readonly string[];
  readonly toNotFake?: readonly string[];
}

/** A loop of timers that never ends is a mistake in the test. */
const MAX_TIMERS = 10_000;
const FRAME_MS = 16;

/** The object that setTimeout returns in Node. */
class FakeTimer {
  readonly id: number;
  readonly interval: number | null;
  readonly run: () => void;
  at: number;
  readonly #restart: (timer: FakeTimer) => void;
  #hasRef = true;

  constructor(
    id: number,
    at: number,
    interval: number | null,
    run: () => void,
    restart: (timer: FakeTimer) => void,
  ) {
    this.id = id;
    this.at = at;
    this.interval = interval;
    this.run = run;
    this.#restart = restart;
  }

  ref(): this {
    this.#hasRef = true;
    return this;
  }

  unref(): this {
    this.#hasRef = false;
    return this;
  }

  hasRef(): boolean {
    return this.#hasRef;
  }

  refresh(): this {
    this.#restart(this);
    return this;
  }

  [Symbol.toPrimitive](): number {
    return this.id;
  }
}

/** The timers of vi.useFakeTimers(). They fire only when the test moves the time. */
export class FakeTimers {
  readonly #timers = new Map<number, FakeTimer>();
  readonly #originals = new Map<string, PropertyDescriptor | undefined>();
  readonly #realPerformanceNow = performance.now;
  #lastId = 0;
  /** The time since the start, which setSystemTime does not change. */
  #elapsed = 0;
  #startedAt: number;

  constructor({ now = Date.now(), toFake, toNotFake = [] }: FakeTimersOptions = {}) {
    this.#startedAt = new Date(now).getTime();
    const fakes = this.#createFakes();
    const known = [...Object.keys(fakes), "performance"];
    const unknown = (toFake ?? []).filter((name) => !known.includes(name));
    if (unknown.length > 0) throw new Error(`ffci cannot fake ${unknown.join(", ")}`);

    const isFaked = (name: string) =>
      toFake ? toFake.includes(name) : !toNotFake.includes(name) && name in globalThis;
    for (const [name, value] of Object.entries(fakes)) {
      if (!isFaked(name)) continue;
      this.#originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
      Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
    }
    if (isFaked("performance")) performance.now = () => this.#elapsed;
  }

  get now(): number {
    return this.#startedAt + this.#elapsed;
  }

  get count(): number {
    return this.#timers.size;
  }

  uninstall(): void {
    for (const [name, descriptor] of this.#originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    performance.now = this.#realPerformanceNow;
  }

  setSystemTime(time: number): void {
    this.#startedAt = time - this.#elapsed;
  }

  clear(): void {
    this.#timers.clear();
  }

  advanceBy(ms: number): void {
    const end = this.#elapsed + ms;
    for (let timer = this.#next(end); timer; timer = this.#next(end)) this.#fire(timer);
    this.#elapsed = end;
  }

  /** Lets promises and real work continue before, between and after the timers. */
  async advanceByAsync(ms: number): Promise<void> {
    const end = this.#elapsed + ms;
    await realTurn();
    for (let timer = this.#next(end); timer; timer = this.#next(end)) {
      this.#fire(timer);
      await realTurn();
    }
    this.#elapsed = end;
  }

  advanceToNext(): void {
    const timer = this.#next();
    if (timer) this.#fire(timer);
  }

  async advanceToNextAsync(): Promise<void> {
    await realTurn();
    this.advanceToNext();
    await realTurn();
  }

  runAll(): void {
    this.#limit((timer) => this.#fire(timer));
  }

  async runAllAsync(): Promise<void> {
    await realTurn();
    for (let count = 0; this.#next(); count++) {
      if (count === MAX_TIMERS) throw new Error(`still timers after ${MAX_TIMERS}`);
      this.advanceToNext();
      await realTurn();
    }
  }

  /** Runs the timers that exist now, and not the ones that they start. */
  runPending(): void {
    this.advanceBy(this.#timeToLast());
  }

  async runPendingAsync(): Promise<void> {
    await realTurn();
    await this.advanceByAsync(this.#timeToLast());
  }

  #timeToLast(): number {
    const last = Math.max(this.#elapsed, ...[...this.#timers.values()].map(({ at }) => at));
    return last - this.#elapsed;
  }

  #limit(visit: (timer: FakeTimer) => void): void {
    for (let count = 0; ; count++) {
      const timer = this.#next();
      if (!timer) return;
      if (count === MAX_TIMERS) throw new Error(`still timers after ${MAX_TIMERS}`);
      visit(timer);
    }
  }

  /** The timer that fires first, and the oldest one when several fire at the same time. */
  #next(end = Number.POSITIVE_INFINITY): FakeTimer | null {
    let next: FakeTimer | null = null;
    for (const timer of this.#timers.values()) {
      if (timer.at <= end && (!next || timer.at < next.at)) next = timer;
    }
    return next;
  }

  #fire(timer: FakeTimer): void {
    this.#elapsed = Math.max(this.#elapsed, timer.at);
    if (timer.interval === null) this.#timers.delete(timer.id);
    else timer.at += timer.interval;
    timer.run();
  }

  #add(callback: Callback, delay: unknown, args: unknown[], repeats = false): FakeTimer {
    const ms = Math.max(0, Number(delay) || 0);
    const interval = repeats ? Math.max(1, ms) : null;
    const restart = (timer: FakeTimer) => {
      timer.at = this.#elapsed + ms;
      this.#timers.set(timer.id, timer);
    };
    const run = () => callback(...args);
    const timer = new FakeTimer(++this.#lastId, this.#elapsed + ms, interval, run, restart);
    this.#timers.set(timer.id, timer);
    return timer;
  }

  #createFakes(): Record<string, unknown> {
    const clear = (timer: unknown) => {
      this.#timers.delete(Number(timer ?? 0));
    };
    return {
      Date: createDate(() => this.now),
      setTimeout: (callback: Callback, ms?: number, ...args: unknown[]) =>
        this.#add(callback, ms, args),
      setInterval: (callback: Callback, ms?: number, ...args: unknown[]) =>
        this.#add(callback, ms, args, true),
      setImmediate: (callback: Callback, ...args: unknown[]) => this.#add(callback, 0, args),
      clearTimeout: clear,
      clearInterval: clear,
      clearImmediate: clear,
      requestAnimationFrame: (callback: Callback) => {
        const delay = FRAME_MS - (this.#elapsed % FRAME_MS);
        const timer = this.#add(() => callback(this.#elapsed), delay, []);
        return timer.id;
      },
      cancelAnimationFrame: clear,
    };
  }
}

const realTurn = () => new Promise<void>((resolve) => realTime.setTimeout(resolve, 0));
