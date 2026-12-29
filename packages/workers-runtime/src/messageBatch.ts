import type { ExecutionContext } from "./executionContext.ts";

export interface MessageInit {
  readonly id: string;
  readonly timestamp: Date | number;
  readonly attempts: number;
  readonly body: unknown;
}

interface RetryOptions {
  readonly delaySeconds?: number;
}

export interface QueueResult {
  readonly outcome: "ok" | "exception";
  readonly retryBatch: { readonly retry: boolean; readonly delaySeconds?: number };
  readonly ackAll: boolean;
  readonly retryMessages: readonly { readonly msgId: string; readonly delaySeconds?: number }[];
  readonly explicitAcks: readonly string[];
}

/** What the handler decided. The first decision wins, and one for the batch wins over the rest. */
type Decision = "ack" | "retry" | null;

class Message {
  readonly id!: string;
  readonly timestamp!: Date;
  readonly body!: unknown;
  readonly attempts!: number;
  readonly #batch: MessageBatch;
  #decision: Decision = null;
  #delay: RetryOptions = {};

  constructor(batch: MessageBatch, { id, timestamp, attempts, body }: MessageInit) {
    const invalid = (field: string, type: string) =>
      new TypeError(
        `Incorrect type for the '${field}' field on 'ServiceBindingQueueMessage': the provided value is not of type '${type}'.`,
      );
    const isTime = typeof timestamp === "number" || timestamp instanceof Date;
    if (!isTime) throw invalid("timestamp", "date");
    if (typeof attempts !== "number") throw invalid("attempts", "number");
    this.#batch = batch;
    defineReadOnly(this, {
      id: String(id),
      timestamp: new Date(timestamp),
      body: structuredClone(body),
      attempts,
    });
  }

  ack(): void {
    if (decisionOf(this.#batch) === null) this.#decision ??= "ack";
  }

  retry(options: RetryOptions = {}): void {
    if (decisionOf(this.#batch) !== null || this.#decision !== null) return;
    this.#decision = "retry";
    this.#delay = pickDelay(options);
  }

  static read(message: Message) {
    return { decision: message.#decision, delay: message.#delay };
  }
}

export class MessageBatch {
  readonly queue!: string;
  readonly messages!: readonly Message[];
  #decision: Decision = null;
  #delay: RetryOptions = {};

  constructor(queue: string, messages: readonly MessageInit[]) {
    if (!Array.isArray(messages)) {
      throw new TypeError(
        "Failed to execute 'createMessageBatch': parameter 2 is not of type 'Array'.",
      );
    }
    const all = messages.map((message: MessageInit) => new Message(this, message));
    defineReadOnly(this, { queue: String(queue), messages: all });
  }

  ackAll(): void {
    this.#decision ??= "ack";
  }

  retryAll(options: RetryOptions = {}): void {
    if (this.#decision !== null) return;
    this.#decision = "retry";
    this.#delay = pickDelay(options);
  }

  static read(batch: MessageBatch) {
    return { decision: batch.#decision, delay: batch.#delay };
  }
}

const decisionOf = (batch: MessageBatch): Decision => MessageBatch.read(batch).decision;

const pickDelay = ({ delaySeconds }: RetryOptions): RetryOptions =>
  delaySeconds === undefined ? {} : { delaySeconds };

/** The fields look like own properties, but an assignment does not change them. */
function defineReadOnly(target: object, values: Readonly<Record<string, unknown>>): void {
  for (const [name, value] of Object.entries(values)) {
    Object.defineProperty(target, name, { get: () => value, enumerable: true });
  }
}

/** The helper of `cloudflare:test`. It leaves out the delays, as the original does. */
export async function getQueueResult(
  batch: MessageBatch,
  context: ExecutionContext,
): Promise<QueueResult> {
  const { retryBatch, retryMessages, ...result } = await finishBatch(batch, context);
  return {
    ...result,
    retryBatch: { retry: retryBatch.retry },
    retryMessages: retryMessages.map(({ msgId }) => ({ msgId })),
  };
}

/** Waits for the work of the context, and says what the handler decided about the messages. */
export async function finishBatch(
  batch: MessageBatch,
  context: ExecutionContext,
): Promise<QueueResult> {
  if (!(batch instanceof MessageBatch)) {
    throw new TypeError(
      "Failed to execute 'getQueueResult': parameter 1 is not of type 'MessageBatch'.\nYou must call 'createMessageBatch()' to get a 'MessageBatch' instance.",
    );
  }
  await context.settle();
  const { decision, delay } = MessageBatch.read(batch);
  const messages = batch.messages.map((message) => ({ id: message.id, ...Message.read(message) }));
  return {
    outcome: "ok",
    retryBatch: { retry: decision === "retry", ...delay },
    ackAll: decision === "ack",
    retryMessages: messages
      .filter((message) => message.decision === "retry")
      .map((message) => ({ msgId: message.id, ...message.delay })),
    explicitAcks: messages
      .filter((message) => message.decision === "ack")
      .map((message) => message.id),
  };
}
