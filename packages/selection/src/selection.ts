import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Bundle } from "#project/bundle";
import type { ProjectConfig } from "#project/config";
import type { TestFile } from "#project/testFiles";
import { ProjectError } from "#shared/errors";
import { requireFromVitest } from "#shared/projectRequire";
import type { FileResult } from "#shared/results";
import { TOOL_VERSION } from "#shared/toolVersion";

import { readSegments, type Segment } from "./functionTree.ts";
import { loadParser } from "./parser.ts";
import { Records, type Trace } from "./records.ts";

const LOCKFILES = [
  "yarn.lock",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
];

/**
 * Chooses the test files that a change can affect. A file is left out only when it passed before,
 * and every function that ran and every file that was read then is the same now.
 */
export class Selection {
  readonly #records: Records;
  readonly #segments: readonly Segment[];
  /** The results of the files that need not run, from their last pass. */
  readonly reused: readonly FileResult[];
  /** Why each of the other files runs. */
  readonly reasons: ReadonlyMap<string, string>;

  private constructor(records: Records, segments: readonly Segment[], files: readonly TestFile[]) {
    this.#records = records;
    this.#segments = segments;
    const find = records.createFinder(segments);
    const reused: FileResult[] = [];
    const reasons = new Map<string, string>();
    for (const { name } of files) {
      const { result, reason } = find(name);
      if (result) reused.push({ ...result, isReused: true });
      else reasons.set(name, reason);
    }
    this.reused = reused;
    this.reasons = reasons;
  }

  static async create(
    root: string,
    cache: string,
    config: ProjectConfig,
    { code, modules }: Bundle,
    files: readonly TestFile[],
  ): Promise<Selection> {
    const lockfiles = findUpwards(root, LOCKFILES).map((file) => NodeFS.readFileSync(file, "utf8"));
    const key = commonKey(root, config, lockfiles);
    const records = new Records(root, cache, key, config.worker?.vars ?? {});
    if (lockfiles.length === 0) throw new ProjectError("the project has no lockfile");
    const segments = readSegments(root, code, modules, await loadParser(root));
    return new Selection(records, segments, files);
  }

  /** Keeps the passes of this run for the next one. */
  save(
    passes: readonly FileResult[],
    traces: ReadonlyMap<string, Trace>,
    files: readonly TestFile[],
  ): void {
    for (const result of passes) {
      const trace = traces.get(result.file);
      if (trace) this.#records.add(result, trace, this.#segments);
    }
    this.#records.save(new Set(files.map(({ name }) => name)));
  }
}

/** Every test depends on these: the tool, Node, the installed packages and the configuration. */
function commonKey(root: string, config: ProjectConfig, lockfiles: readonly string[]): string {
  const require = requireFromVitest(root);
  const versionOf = (name: string): string => {
    try {
      return require(`${name}/package.json`).version;
    } catch {
      return "";
    }
  };
  // The variables are not here, because it is known which test reads which one.
  const worker = config.worker && { ...config.worker, vars: null };
  const settings = JSON.stringify({ ...config, worker }, (_key, value: unknown) =>
    value instanceof RegExp ? String(value) : value,
  );
  const versions = ["vitest", "vite", "jsdom", "happy-dom"].map(versionOf);
  return NodeCrypto.hash(
    "sha1",
    JSON.stringify([TOOL_VERSION, process.version, versions, settings, lockfiles]),
  );
}

/** The lockfile of a workspace is in a folder above the project. */
function findUpwards(from: string, names: readonly string[]): string[] {
  const found = names
    .map((name) => NodePath.join(from, name))
    .filter((file) => NodeFS.existsSync(file));
  const parent = NodePath.dirname(from);
  return found.length > 0 || parent === from ? found : findUpwards(parent, names);
}
