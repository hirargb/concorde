import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

/** What one test file used that is not in the bundle. */
export interface UsedInputs {
  /** The absolute paths of files and folders that it read. */
  readonly files: readonly string[];
  /** The variables of the Worker that it read. */
  readonly variables: readonly string[];
  /** Why the inputs are not fully known. Such a file always runs. */
  readonly unknown: string | null;
}

/** Stands for the list of the names of all variables. */
export const ALL_NAMES = "*";

/** The modules of Node whose results depend only on the arguments. */
const PURE = new Set(
  [
    "assert assert/strict async_hooks buffer console constants crypto diagnostics_channel events",
    "path path/posix path/win32 perf_hooks process punycode querystring stream stream/consumers",
    "stream/promises stream/web string_decoder timers timers/promises url util util/types zlib",
  ].flatMap((names) => names.split(" ")),
);
/** These read the file or the folder that the first argument names. */
const READS = new Set(
  [
    "access accessSync existsSync lstat lstatSync readFile readFileSync readdir readdirSync",
    "realpath realpathSync stat statSync",
  ].flatMap((names) => names.split(" ")),
);

/** Follows what a test file asks for from outside the bundle. */
export class InputTracker {
  readonly #files = new Set<string>();
  readonly #variables = new Set<string>();
  #unknown: string | null = null;

  addFile(file: string): void {
    this.#files.add(NodePath.resolve(file));
  }

  /** Reports each variable that is read, because most tests read only a few of them. */
  wrapVariables<Variables extends object>(variables: Variables): Variables {
    const add = (key: string | symbol) => {
      if (typeof key === "string") this.#variables.add(key);
    };
    return new Proxy(variables, {
      get: (target, key, receiver) => {
        add(key);
        return Reflect.get(target, key, receiver);
      },
      has: (target, key) => {
        add(key);
        return Reflect.has(target, key);
      },
      ownKeys: (target) => {
        add(ALL_NAMES);
        return Reflect.ownKeys(target);
      },
      getOwnPropertyDescriptor: (target, key) => {
        add(key);
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
  }

  addUnknown(reason: string): void {
    this.#unknown ??= reason;
  }

  /** Gives the module itself, or for the file system one that reports each read. */
  wrap(id: string, module: unknown): unknown {
    const name = id.replace(/^node:/, "");
    if (name === "fs" || name === "fs/promises") return this.#wrapFileSystem(name, module);
    if (!NodeModule.isBuiltin(id) || !PURE.has(name)) this.addUnknown(`it uses ${id}`);
    return module;
  }

  take(): UsedInputs {
    const used = {
      files: [...this.#files],
      variables: [...this.#variables],
      unknown: this.#unknown,
    };
    this.#files.clear();
    this.#variables.clear();
    this.#unknown = null;
    return used;
  }

  #wrapFileSystem(name: string, module: unknown): object {
    const wrappers = new Map<unknown, unknown>();
    return new Proxy(Object(module), {
      get: (target, key, receiver) => {
        const value: unknown = Reflect.get(target, key, receiver);
        if (key === "promises") return this.#wrapFileSystem("fs/promises", value);
        if (typeof key !== "string" || typeof value !== "function" || /^[A-Z]/.test(key)) {
          return value;
        }
        const wrapper = wrappers.get(value) ?? this.#wrapFunction(`${name}.${key}`, key, value);
        wrappers.set(value, wrapper);
        return wrapper;
      },
    });
  }

  #wrapFunction(label: string, key: string, original: Function): unknown {
    // A test that replaced the function must get its own replacement back.
    if ("mock" in original) return original;
    const report = (args: readonly unknown[]) => {
      const file = READS.has(key) ? toPath(args[0]) : null;
      const isRecursive = Object(args[1]).recursive === true;
      if (file === null || isRecursive) this.addUnknown(`it calls ${label}`);
      else this.addFile(file);
    };
    return new Proxy(original, {
      apply(target, self, args) {
        report(args);
        return Reflect.apply(target, self, args);
      },
    });
  }
}

function toPath(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value instanceof URL && value.protocol === "file:") return NodeURL.fileURLToPath(value);
  return null;
}

/** Changes when the content of a file, or the list of names in a folder, changes. */
export function hashFile(file: string): string {
  try {
    return NodeCrypto.hash("sha1", readFileOrNames(file));
  } catch {
    return "absent";
  }
}

/** Reads without a check before it, because a file can become a folder between the two. */
function readFileOrNames(file: string): Buffer | string {
  try {
    return NodeFS.readFileSync(file);
  } catch (error) {
    if (Object(error).code !== "EISDIR") throw error;
    return JSON.stringify(NodeFS.readdirSync(file).sort());
  }
}
