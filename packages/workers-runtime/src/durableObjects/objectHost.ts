import { realTime } from "#virtual-time/virtualClock";

import { ExecutionContext } from "../executionContext.ts";
import type { DurableObjectId } from "./objectId.ts";
import { DurableObjectStorage, ObjectData } from "./storage.ts";

export interface ObjectEnvironment {
  readonly env: object;
  /** The class that the Worker exports under this name. */
  readonly loadClass: () => Promise<new (state: DurableObjectState, env: object) => object>;
  readonly setTimeout: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout: (timer: unknown) => void;
  readonly now: () => number;
}

interface AlarmInfo {
  readonly retryCount: number;
  readonly isRetry: boolean;
}

const MAX_ALARM_RETRIES = 6;
const FIRST_RETRY_MS = 2_000;

const nextTurn = () => new Promise<void>((resolve) => realTime.setImmediate(() => resolve()));

/** What the constructor of an object gets first. */
export class DurableObjectState {
  readonly id: DurableObjectId;
  readonly storage: DurableObjectStorage;
  readonly props = {};
  readonly exports = {};
  readonly #context = new ExecutionContext();
  readonly #onBroken: () => void;
  #gate: Promise<unknown> | null = null;

  constructor(id: DurableObjectId, storage: DurableObjectStorage, onBroken: () => void) {
    this.id = id;
    this.storage = storage;
    this.#onBroken = onBroken;
  }

  waitUntil(work: unknown): void {
    this.#context.waitUntil(work);
  }

  /** No other event reaches the object before the work ends. A failure resets the object. */
  blockConcurrencyWhile<T>(work: () => Promise<T>): Promise<T> {
    const run = (async () => work())();
    const gate = run.catch((error: unknown) => {
      if (typeof error === "object" && error !== null) {
        Object.assign(error, { durableObjectReset: true });
      }
      this.#onBroken();
      throw error;
    });
    // The event that waits at the gate gets the error too, so it is never lost.
    gate.catch(() => {});
    this.#gate = gate;
    const open = () => {
      if (this.#gate === gate) this.#gate = null;
    };
    gate.then(open, () => {});
    return gate;
  }

  abort(reason?: unknown): never {
    this.#onBroken();
    throw reason instanceof Error ? reason : new Error(String(reason ?? "the object was aborted"));
  }

  static gateOf(state: DurableObjectState): Promise<unknown> | null {
    return state.#gate;
  }
}

interface Running {
  readonly instance: object;
  readonly state: DurableObjectState;
}

/**
 * One object: its data, and the instance while it is in memory. Each event starts in a turn of its
 * own, so an event that only waits for storage ends before the next one starts, as with the input
 * gates of the original.
 */
export class ObjectHost {
  readonly id: DurableObjectId;
  readonly data: ObjectData;
  readonly #environment: ObjectEnvironment;
  #running: Promise<Running> | null = null;
  #alarmTimer: unknown = null;
  /** How many instances this object had. */
  #lives = 0;

  constructor(id: DurableObjectId, hasSql: boolean, environment: ObjectEnvironment) {
    this.id = id;
    this.#environment = environment;
    this.data = new ObjectData({ hasSql, onAlarm: (time) => this.#planAlarm(time) });
  }

  async deliver<T>(work: (instance: object, state: DurableObjectState) => T | Promise<T>) {
    await nextTurn();
    const running = (this.#running ??= this.#start());
    const { instance, state } = await running;
    for (
      let gate = DurableObjectState.gateOf(state);
      gate;
      gate = DurableObjectState.gateOf(state)
    ) {
      await gate;
      await nextTurn();
    }
    return work(instance, state);
  }

  /** Ends the instance. The next event starts a new one with the same data. */
  evict(): void {
    this.#running = null;
  }

  [Symbol.dispose](): void {
    this.evict();
    this.#planAlarm(null);
    this.data[Symbol.dispose]();
  }

  async #start(): Promise<Running> {
    const life = ++this.#lives;
    // A later instance must not end because this one breaks.
    const onBroken = () => {
      if (life === this.#lives) this.evict();
    };
    try {
      const Class = await this.#environment.loadClass();
      const storage = new DurableObjectStorage(this.data);
      const state = new DurableObjectState(this.id, storage, onBroken);
      return { instance: new Class(state, this.#environment.env), state };
    } catch (error) {
      onBroken();
      throw error;
    }
  }

  #planAlarm(time: number | null, retryCount = 0): void {
    if (this.#alarmTimer !== null) this.#environment.clearTimeout(this.#alarmTimer);
    this.#alarmTimer = null;
    if (time === null) return;
    const delay = Math.max(0, time - this.#environment.now());
    this.#alarmTimer = this.#environment.setTimeout(() => void this.#fireAlarm(retryCount), delay);
  }

  async #fireAlarm(retryCount: number): Promise<void> {
    this.#alarmTimer = null;
    this.data.alarm = null;
    const info: AlarmInfo = { retryCount, isRetry: retryCount > 0 };
    try {
      await this.deliver(async (instance) => {
        const alarm: unknown = Reflect.get(instance, "alarm");
        if (typeof alarm === "function") {
          await alarm.apply(instance, retryCount > 0 ? [info] : []);
        }
      });
    } catch (error) {
      console.error(error);
      const wasSetAgain = this.data.alarm !== null;
      if (retryCount >= MAX_ALARM_RETRIES || wasSetAgain) return;
      this.#planAlarm(this.#environment.now() + FIRST_RETRY_MS * 2 ** retryCount, retryCount + 1);
    }
  }
}
