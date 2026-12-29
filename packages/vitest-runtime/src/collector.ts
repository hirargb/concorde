import {
  createSuite,
  type HookBody,
  type HookKind,
  type Mode,
  type Suite,
  type TestBody,
} from "./suite.ts";
import { formatTitle, parseTable, type TitleFormat, toTitle } from "./titles.ts";

export interface Timeouts {
  readonly testTimeout: number;
  readonly hookTimeout: number;
  /** How often a test runs again after a failure, when the test itself does not say it. */
  readonly retry: number;
}

interface TaskOptions {
  readonly timeout?: number;
  readonly skip?: boolean;
  readonly only?: boolean;
  readonly todo?: boolean;
  readonly fails?: boolean;
  readonly retry?: number;
  readonly repeats?: number;
}

type Body = (...args: unknown[]) => unknown;
type BodyOrOptions = Body | TaskOptions | number | undefined;
type Declare = (mode: Mode, name: string, body: Body, options: TaskOptions) => void;

function parseArguments(first: BodyOrOptions, second: BodyOrOptions) {
  const [body, options] = typeof first === "function" ? [first, second] : [second, first];
  if (body !== undefined && typeof body !== "function") throw new Error("a test needs a function");
  const parsed: TaskOptions = typeof options === "number" ? { timeout: options } : { ...options };
  return { body, options: parsed };
}

const isTemplate = (rows: unknown): rows is TemplateStringsArray =>
  Array.isArray(rows) && "raw" in rows;

/** Builds describe and it with the forms that both have, such as skip, only, each and runIf. */
function withForms(declare: Declare, titles: TitleFormat) {
  const inMode = (mode: Mode, extra: TaskOptions = {}) => {
    const add = (name: string, body: Body | undefined, options: TaskOptions) => {
      const isOff = options.skip || options.todo || !body;
      const selected = isOff ? "skip" : options.only ? "only" : mode;
      declare(selected, name, body ?? (() => {}), { ...options, ...extra });
    };
    const forEachRow =
      (call: (body: Body, row: unknown, args: readonly unknown[]) => unknown) =>
      (rows: readonly unknown[], ...values: unknown[]) =>
      (name: unknown, first?: BodyOrOptions, second?: BodyOrOptions) => {
        const { body, options } = parseArguments(first, second);
        const list = isTemplate(rows) ? parseTable(rows, values) : [...rows];
        for (const [index, row] of list.entries()) {
          const title = formatTitle(titles, toTitle(name), Array.isArray(row) ? row : [row], index);
          add(title, body && ((...args) => call(body, row, args)), options);
        }
      };
    return Object.assign(
      (name: unknown, first?: BodyOrOptions, second?: BodyOrOptions) => {
        const { body, options } = parseArguments(first, second);
        add(toTitle(name), body, options);
      },
      {
        each: forEachRow((body, row) => (Array.isArray(row) ? body(...row) : body(row))),
        for: forEachRow((body, row, args) => body(row, ...args)),
      },
    );
  };

  const run = inMode("run");
  const skip = inMode("skip");
  return Object.assign(run, {
    skip,
    only: inMode("only"),
    todo: skip,
    fails: inMode("run", { fails: true }),
    // One test at a time gives the same result, because a test cannot see which others run.
    concurrent: inMode("run"),
    sequential: inMode("run"),
    skipIf: (condition: unknown) => (condition ? skip : run),
    runIf: (condition: unknown) => (condition ? run : skip),
  });
}

/** Collects the suites and tests that a file declares. */
export class Collector {
  readonly root = createSuite("", "run");
  readonly describe: ReturnType<typeof withForms>;
  readonly it: ReturnType<typeof withForms>;
  readonly #bodies = new Map<Suite, Body>();
  /** The options that a suite gives to the tests in it. */
  readonly #inherited = new Map<Suite, TaskOptions>();
  #current: Suite = this.root;
  #timeouts: Timeouts;

  constructor(timeouts: Timeouts, titles: TitleFormat) {
    this.#timeouts = timeouts;
    this.describe = withForms((mode, name, body, { timeout, retry }) => {
      const suite = createSuite(name, mode);
      this.#current.tasks.push(suite);
      this.#bodies.set(suite, body);
      this.#inherited.set(suite, {
        ...this.#inherited.get(this.#current),
        ...(timeout !== undefined && { timeout }),
        ...(retry !== undefined && { retry }),
      });
    }, titles);
    this.it = withForms((mode, name, body: TestBody, options) => {
      const inherited = this.#inherited.get(this.#current);
      const retry = options.retry ?? inherited?.retry ?? this.#timeouts.retry;
      if (options.repeats || typeof retry !== "number") {
        throw new Error(`repeats, and retry with conditions, are not supported: ${name}`);
      }
      const timeoutMs = options.timeout ?? inherited?.timeout ?? this.#timeouts.testTimeout;
      const mustFail = options.fails === true;
      this.#current.tasks.push({ kind: "test", name, mode, body, timeoutMs, retry, mustFail });
    }, titles);
  }

  setTimeouts(timeouts: Partial<Timeouts>): void {
    this.#timeouts = { ...this.#timeouts, ...timeouts };
  }

  /** Runs the bodies of describe. As in vitest, that is after the file itself has loaded. */
  async collect(suite: Suite = this.root): Promise<void> {
    this.#current = suite;
    await this.#bodies.get(suite)?.();
    for (const task of suite.tasks) if (task.kind === "suite") await this.collect(task);
  }

  hook(kind: HookKind) {
    return (body: HookBody, timeout?: number) => {
      const timeoutMs = timeout ?? this.#timeouts.hookTimeout;
      this.#current[kind].push({ body, timeoutMs });
    };
  }
}
