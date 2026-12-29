import * as NodePath from "node:path";

import type { TestLibraries } from "./libraries.ts";
import type { TestIdentity } from "./suite.ts";

interface SnapshotAssertion {
  readonly filepath: string;
  readonly name: string;
  readonly testId: string;
  readonly received: unknown;
  readonly message?: string | undefined;
  readonly isInline?: boolean;
  readonly inlineSnapshot?: string | undefined;
  readonly properties?: object | undefined;
  readonly errorMessage?: string | undefined;
  readonly error?: Error;
}

interface SnapshotClient {
  setup(file: string, options: object): Promise<void>;
  assert(assertion: SnapshotAssertion): void;
  finish(file: string): Promise<unknown>;
}

/** The part of @vitest/snapshot that this project uses. */
export interface SnapshotLibrary {
  readonly SnapshotClient: new (options: {
    isEqual(a: unknown, b: unknown): boolean;
  }) => SnapshotClient;
  readonly NodeSnapshotEnvironment: new (options: object) => object;
  stripSnapshotIndentation(snapshot: string): string;
  addSerializer(serializer: unknown): void;
}

interface ChaiUtils {
  flag(assertion: object, name: string): unknown;
  addMethod(target: object, name: string, method: (this: object, ...args: never[]) => void): void;
}
export type AssertionPlugin = (
  chai: { readonly Assertion: { readonly prototype: object } },
  utils: ChaiUtils,
) => void;

/**
 * The library looks up the place of an inline snapshot in the stack, to write a new one there. This
 * tool never writes, so the place does not matter, and a real stack is lost after an await.
 */
const CALL_SITE = Object.assign(new Error("snapshot"), {
  stack: [
    "Error: snapshot",
    ...["__INLINE_SNAPSHOT__", "wrapper", "test"].map(
      (name) => `    at ${name} (/snapshot.ts:1:1)`,
    ),
  ].join("\n"),
});

/** The place where vitest keeps the snapshots of a test file. */
export const snapshotFile = (file: string) =>
  NodePath.join(NodePath.dirname(file), "__snapshots__", `${NodePath.basename(file)}.snap`);

/** Connects vitest's snapshots to expect. It compares only: a missing snapshot is a failure. */
export class Snapshots {
  readonly #library: SnapshotLibrary;
  readonly #client: SnapshotClient;
  #file = "";
  #test: TestIdentity | null = null;

  constructor({ snapshots, isEqual, addAssertions }: TestLibraries) {
    this.#library = snapshots;
    this.#client = new snapshots.SnapshotClient({ isEqual });
    addAssertions(this.#plugin);
  }

  async open(file: string): Promise<void> {
    this.#file = file;
    this.#test = null;
    await this.#client.setup(file, {
      updateSnapshot: "none",
      snapshotEnvironment: new this.#library.NodeSnapshotEnvironment({}),
      snapshotFormat: { printBasicPrototype: false, escapeString: false },
    });
  }

  startTest(test: TestIdentity): void {
    this.#test = test;
  }

  async close(): Promise<void> {
    await this.#client.finish(this.#file);
  }

  readonly #plugin: AssertionPlugin = ({ Assertion }, utils) => {
    const add = (
      names: readonly string[],
      isInline: boolean,
      read: (assertion: object) => unknown,
    ) => {
      const assertSnapshot = (assertion: object, name: string, args: readonly unknown[]) => {
        if (utils.flag(assertion, "negate")) throw new Error(`${name} cannot be used with "not"`);
        const message = utils.flag(assertion, "message");
        this.#assert({
          received: read(assertion),
          errorMessage: typeof message === "string" ? message : undefined,
          ...(isInline ? this.#inlineArguments(args) : fileArguments(args)),
        });
      };
      for (const name of names) {
        utils.addMethod(Assertion.prototype, name, function (this: object, ...args: unknown[]) {
          assertSnapshot(this, name, args);
        });
      }
    };
    const value = (assertion: object) => utils.flag(assertion, "object");
    const thrown = (assertion: object) =>
      errorOf(value(assertion), utils.flag(assertion, "promise"));
    add(["toMatchSnapshot", "matchSnapshot"], false, value);
    add(["toMatchInlineSnapshot"], true, value);
    add(["toThrowErrorMatchingSnapshot"], false, thrown);
    add(["toThrowErrorMatchingInlineSnapshot"], true, thrown);
  };

  #assert(assertion: Omit<SnapshotAssertion, "filepath" | "name" | "testId">): void {
    if (!this.#test) throw new Error("a snapshot needs a running test");
    const { id, names } = this.#test;
    this.#client.assert({
      ...assertion,
      filepath: this.#file,
      name: names.join(" > "),
      testId: String(id),
    });
  }

  /** toMatchInlineSnapshot(properties?, snapshot?, hint?) */
  #inlineArguments(args: readonly unknown[]) {
    const [properties, snapshot, message] =
      typeof args[0] === "string" ? [undefined, ...args] : args;
    return {
      isInline: true,
      error: CALL_SITE,
      properties: Object(properties) === properties ? Object(properties) : undefined,
      inlineSnapshot:
        typeof snapshot === "string" ? this.#library.stripSnapshotIndentation(snapshot) : undefined,
      message: typeof message === "string" ? message : undefined,
    };
  }
}

/** toMatchSnapshot(properties?, hint?) */
function fileArguments(args: readonly unknown[]) {
  const [properties, message] = typeof args[0] === "string" ? [undefined, args[0]] : args;
  return {
    properties: Object(properties) === properties ? Object(properties) : undefined,
    message: typeof message === "string" ? message : undefined,
  };
}

function errorOf(value: unknown, promise: unknown): unknown {
  if (typeof value !== "function") {
    if (promise) return value;
    throw new Error("the snapshot of an error needs a function");
  }
  if (promise === "rejects") return value();
  try {
    value();
  } catch (error) {
    return error;
  }
  throw new Error("snapshot function didn't throw");
}
