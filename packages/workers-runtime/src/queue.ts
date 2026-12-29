import * as NodeCrypto from "node:crypto";

import type { MessageInit, QueueResult } from "./messageBatch.ts";

export interface QueueConsumer {
  readonly maxBatchSize?: number;
  /** In seconds. */
  readonly maxBatchTimeout?: number;
  readonly maxRetries?: number;
  readonly deadLetterQueue?: string;
  readonly retryDelay?: number;
}

type ContentType = "text" | "json" | "bytes" | "v8";

interface SendOptions {
  readonly contentType?: ContentType;
  readonly delaySeconds?: number;
}

interface QueuedMessage {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: unknown;
  failures: number;
}

export interface QueueHost {
  /** Gives a batch to the queue() handler of the Worker. */
  readonly dispatch: (queue: string, messages: readonly MessageInit[]) => Promise<QueueResult>;
  readonly setTimeout: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout: (timer: unknown) => void;
  readonly now: () => number;
}

const DEFAULTS = { maxBatchSize: 5, maxBatchTimeout: 1, maxRetries: 2 };

/** All queues of the Worker. A queue without a consumer drops its messages. */
export class QueueBroker {
  readonly #host: QueueHost;
  readonly #consumers: Readonly<Record<string, QueueConsumer>>;
  readonly #waiting = new Map<string, QueuedMessage[]>();
  readonly #flushes = new Map<string, { readonly timer: unknown; readonly isImmediate: boolean }>();

  constructor(consumers: Readonly<Record<string, QueueConsumer>>, host: QueueHost) {
    this.#consumers = consumers;
    this.#host = host;
  }

  accept(queue: string, bodies: readonly { body: unknown; delay: number }[]): void {
    if (!this.#consumers[queue]) return;
    for (const { body, delay } of bodies) {
      const timestamp = new Date(this.#host.now());
      const id = NodeCrypto.randomBytes(16).toString("hex");
      this.#enqueue(queue, { id, timestamp, body, failures: 0 }, delay);
    }
  }

  #enqueue(queue: string, message: QueuedMessage, delaySeconds: number): void {
    const add = () => {
      const waiting = this.#waiting.get(queue) ?? [];
      waiting.push(message);
      this.#waiting.set(queue, waiting);
      this.#planFlush(queue);
    };
    this.#host.setTimeout(add, delaySeconds * 1_000);
  }

  /** A full batch goes out at once, and a smaller one after the timeout. */
  #planFlush(queue: string): void {
    const { maxBatchSize, maxBatchTimeout } = { ...DEFAULTS, ...this.#consumers[queue] };
    const isFull = (this.#waiting.get(queue)?.length ?? 0) >= maxBatchSize;
    const planned = this.#flushes.get(queue);
    if (planned) {
      if (planned.isImmediate || !isFull) return;
      this.#host.clearTimeout(planned.timer);
    }
    const delay = isFull ? 0 : maxBatchTimeout * 1_000;
    const timer = this.#host.setTimeout(() => void this.#flush(queue), delay);
    this.#flushes.set(queue, { timer, isImmediate: delay === 0 });
  }

  async #flush(queue: string): Promise<void> {
    const consumer = { ...DEFAULTS, ...this.#consumers[queue] };
    const waiting = this.#waiting.get(queue) ?? [];
    const batch = waiting.splice(0, consumer.maxBatchSize);
    const result = await this.#dispatch(queue, batch);
    const retryAll = result === null || result.retryBatch.retry;
    const retries = new Map(
      result?.retryMessages.map(({ msgId, delaySeconds }) => [msgId, delaySeconds]),
    );
    const defaultDelay = result?.retryBatch.delaySeconds ?? consumer.retryDelay ?? 0;
    for (const message of batch) {
      if (!retryAll && !retries.has(message.id)) continue;
      message.failures++;
      if (message.failures <= consumer.maxRetries) {
        this.#enqueue(queue, message, retries.get(message.id) ?? defaultDelay);
      } else if (consumer.deadLetterQueue && this.#consumers[consumer.deadLetterQueue]) {
        this.#enqueue(consumer.deadLetterQueue, { ...message, failures: 0 }, 0);
      }
    }
    this.#flushes.delete(queue);
    if (waiting.length > 0) this.#planFlush(queue);
  }

  /** Null when the handler failed. */
  async #dispatch(queue: string, batch: readonly QueuedMessage[]): Promise<QueueResult | null> {
    const messages = batch.map(({ id, timestamp, body, failures }) => ({
      id,
      timestamp,
      body,
      attempts: failures + 1,
    }));
    try {
      return await this.#host.dispatch(queue, messages);
    } catch (error) {
      console.error(error);
      return null;
    }
  }
}

/** The binding of a producer. */
export class WorkerQueue {
  readonly #broker: QueueBroker;
  readonly #name: string;
  readonly #defaultType: ContentType;
  readonly #delay: number;

  constructor(broker: QueueBroker, name: string, defaultType: ContentType, delay = 0) {
    this.#broker = broker;
    this.#name = name;
    this.#defaultType = defaultType;
    this.#delay = delay;
  }

  async send(body: unknown, options: SendOptions = {}): Promise<void> {
    this.#broker.accept(this.#name, [this.#toMessage(body, options)]);
  }

  async sendBatch(
    messages: Iterable<{ readonly body: unknown } & SendOptions>,
    { delaySeconds }: Pick<SendOptions, "delaySeconds"> = {},
  ): Promise<void> {
    const all = [...messages].map(({ body, ...options }) =>
      this.#toMessage(body, { ...(delaySeconds !== undefined && { delaySeconds }), ...options }),
    );
    if (all.length === 0) throw new TypeError("sendBatch() requires at least one message");
    this.#broker.accept(this.#name, all);
  }

  #toMessage(body: unknown, { contentType, delaySeconds }: SendOptions) {
    const delay = delaySeconds ?? this.#delay;
    return { body: transport(body, contentType ?? this.#defaultType), delay };
  }
}

/** Gives the body as it arrives at the consumer. */
function transport(body: unknown, type: ContentType): unknown {
  const wrongType = (expected: string) =>
    new TypeError(
      `Content Type "${type}" requires a value of type ${expected}, but received: ${typeof body}`,
    );
  switch (type) {
    case "text":
      if (typeof body !== "string") throw wrongType("string");
      return body;
    case "bytes":
      if (!ArrayBuffer.isView(body)) throw wrongType("ArrayBufferView");
      return new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice();
    case "json": {
      const json: unknown = JSON.stringify(body);
      if (typeof json !== "string") throw new Error("Queue send failed: Internal Server Error");
      return JSON.parse(json);
    }
    case "v8":
      return structuredClone(body);
    default:
      throw new TypeError(`Unsupported queue message content type: ${String(type)}`);
  }
}
