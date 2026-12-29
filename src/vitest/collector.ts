import * as util from "node:util";

import {
  createSuite,
  type HookBody,
  type HookKind,
  type Mode,
  type Suite,
  type TestBody,
} from "./suite.ts";

export interface Timeouts {
  readonly testTimeout: number;
  readonly hookTimeout: number;
}

interface TaskOptions {
  readonly timeout?: number;
  readonly skip?: boolean;
  readonly retry?: number;
  readonly concurrent?: boolean;
}

type Body = (...args: unknown[]) => unknown;
type BodyOrOptions = Body | TaskOptions | number | undefined;
type Declare = (mode: Mode, name: string, body: Body, options: TaskOptions) => void;

function parseArguments(first: BodyOrOptions, second: BodyOrOptions) {
  const [body, options] = typeof first === "function" ? [first, second] : [second, first];
  if (body !== undefined && typeof body !== "function") throw new Error("a test needs a function");
  return {
    body: body ?? (() => {}),
    options: typeof options === "number" ? { timeout: options } : Object(options ?? {}),
  };
}

/** Builds describe and it with the forms that both have: skip, only, todo, each and the conditions. */
function withModes(declare: Declare) {
  const inMode = (mode: Mode) => (name: unknown, first?: BodyOrOptions, second?: BodyOrOptions) => {
    const { body, options } = parseArguments(first, second);
    declare(options.skip ? "skip" : mode, String(name), body, options);
  };
  const run = inMode("run");
  const skip = inMode("skip");
  const each =
    (rows: readonly unknown[]) => (name: string, first?: BodyOrOptions, second?: BodyOrOptions) => {
      const { body, options } = parseArguments(first, second);
      for (const [index, row] of rows.entries()) {
        const values: readonly unknown[] = Array.isArray(row) ? row : [row];
        const title = util.format(name.replaceAll("%#", String(index)), ...values);
        // util.format appends the values that the title does not use.
        const unused = values.slice(countPlaceholders(name)).map((value) => util.format(value));
        const ending = unused.length > 0 ? ` ${unused.join(" ")}` : "";
        declare(
          "run",
          title.slice(0, title.length - ending.length),
          () => body(...values),
          options,
        );
      }
    };
  return Object.assign(run, {
    skip,
    only: inMode("only"),
    todo: (name: string) => skip(name),
    skipIf: (condition: unknown) => (condition ? skip : run),
    runIf: (condition: unknown) => (condition ? run : skip),
    each,
  });
}

const countPlaceholders = (title: string) => title.match(/%[sdifjoOc]/g)?.length ?? 0;

/** Collects the suites and tests that a file declares while it loads. */
export class Collector {
  readonly root = createSuite("", "run");
  #current: Suite = this.root;
  #timeouts: Timeouts;

  constructor(timeouts: Timeouts) {
    this.#timeouts = timeouts;
  }

  setTimeouts(timeouts: Partial<Timeouts>): void {
    this.#timeouts = { ...this.#timeouts, ...timeouts };
  }

  readonly describe = withModes((mode, name, body) => {
    const suite = createSuite(name, mode);
    const parent = this.#current;
    parent.tasks.push(suite);
    this.#current = suite;
    try {
      if (body() instanceof Promise) throw new Error(`async describe is not supported: ${name}`);
    } finally {
      this.#current = parent;
    }
  });

  readonly it = withModes((mode, name, body: TestBody, options) => {
    if (options.retry || options.concurrent) {
      throw new Error(`retry and concurrent are not supported: ${name}`);
    }
    const timeoutMs = options.timeout ?? this.#timeouts.testTimeout;
    this.#current.tasks.push({ kind: "test", name, mode, body, timeoutMs });
  });

  hook(kind: HookKind) {
    return (body: HookBody, timeout?: number) => {
      const timeoutMs = timeout ?? this.#timeouts.hookTimeout;
      this.#current[kind].push({ body, timeoutMs });
    };
  }
}
