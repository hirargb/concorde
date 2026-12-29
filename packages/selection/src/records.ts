import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { FileResult } from "#shared/results";

import type { FunctionNode, Segment } from "./functionTree.ts";
import { ALL_NAMES, hashFile, type UsedInputs } from "./inputs.ts";

/** What a test file ran and read when it passed. */
export interface Trace {
  /** The start and the end of each function of the bundle that ran, as one flat list. */
  readonly ranges: readonly number[];
  readonly inputs: UsedInputs;
}

/** One pass of a test file, with everything that the result depends on. */
interface PassRecord {
  /** Places in the list of parts. */
  readonly parts: readonly number[];
  readonly inputs: Readonly<Record<string, string>>;
  readonly result: FileResult;
}

/** The functions of one segment that ran: its name, and then a path and a hash for each. */
type Part = readonly [segment: string, ...pathsAndHashes: string[]];

interface SavedRecords {
  /** Stands for all that every test depends on. Records with another key are not used. */
  readonly key: string;
  readonly parts: readonly Part[];
  readonly files: Readonly<Record<string, readonly PassRecord[]>>;
  /** Why the inputs of a file are not known, for the files that always run. */
  readonly unknown: Readonly<Record<string, string>>;
}

/** The last passes of each file, so that a change of the branch does not lose them all. */
const RECORDS_PER_FILE = 4;

/** Marks an input that is a variable of the Worker and not a file. */
const VARIABLE = "variable:";

const recordsFile = (directory: string) => NodePath.join(directory, "selection.json");

/** An earlier pass that still counts, or the reason why the file must run. */
type Found =
  | { readonly result: FileResult; readonly reason: null }
  | { readonly result: null; readonly reason: string };

const describePlace = (root: string, place: string) =>
  place
    .replace(VARIABLE, "variable ")
    .replace(/^[a-z-]+:(?=\/)/, "")
    .replace(`${root}${NodePath.sep}`, "");

export class Records {
  readonly #root: string;
  readonly #directory: string;
  readonly #key: string;
  readonly #files = new Map<string, readonly (PassRecord & { readonly own: readonly Part[] })[]>();
  readonly #unknown = new Map<string, string>();
  readonly #variables: Readonly<Record<string, unknown>>;

  constructor(
    root: string,
    directory: string,
    key: string,
    variables: Readonly<Record<string, unknown>>,
  ) {
    this.#root = root;
    this.#directory = directory;
    this.#key = key;
    this.#variables = variables;
    try {
      this.#load(JSON.parse(NodeFS.readFileSync(recordsFile(directory), "utf8")));
    } catch {
      // A file that is missing or broken only means that every test runs once more.
      this.#files.clear();
      this.#unknown.clear();
    }
  }

  #load({ key, parts, files, unknown }: SavedRecords): void {
    if (key !== this.#key) return;
    for (const [file, reason] of Object.entries(unknown)) this.#unknown.set(file, reason);
    for (const [file, records] of Object.entries(files)) {
      const complete = records.map((record) => ({
        ...record,
        own: record.parts.map((index) => {
          const part = parts[index];
          if (!part) throw new Error("a part is missing");
          return part;
        }),
      }));
      this.#files.set(file, complete);
    }
  }

  /** Finds a pass of the file that ran only code and inputs that are the same now. */
  createFinder(segments: readonly Segment[]): (file: string) => Found {
    const trees = new Map(segments.map(({ name, tree }) => [name, tree]));
    const partResults = new Map<string, boolean>();
    const inputHashes = new Map<string, string>();
    const isSamePart = (part: Part) => {
      const key = JSON.stringify(part);
      const known = partResults.get(key);
      if (known !== undefined) return known;
      const isSame = matches(trees.get(part[0]), part);
      partResults.set(key, isSame);
      return isSame;
    };
    const isSameInput = ([file, expected]: readonly [string, string]) => {
      const current = inputHashes.get(file) ?? this.#hashInput(file);
      inputHashes.set(file, current);
      return current === expected;
    };
    return (file) => {
      let reason = this.#unknown.get(file) ?? "it has no earlier pass";
      for (const { own, inputs, result } of this.#files.get(file) ?? []) {
        const part = own.find((candidate) => !isSamePart(candidate));
        const input = Object.entries(inputs).find((entry) => !isSameInput(entry));
        if (!part && !input) return { result, reason: null };
        reason = `${describePlace(this.#root, part?.[0] ?? input?.[0] ?? "")} changed`;
      }
      return { result: null, reason };
    };
  }

  add(result: FileResult, trace: Trace, segments: readonly Segment[]): void {
    const own = coveredParts(trace.ranges, segments);
    // Code always runs. Without it the measurement failed, and the record would match everything.
    if (own.length === 0) return;
    this.#unknown.delete(result.file);
    if (trace.inputs.unknown !== null) {
      this.#unknown.set(result.file, `${trace.inputs.unknown}, so its inputs are not known`);
      return;
    }
    const inputs = Object.fromEntries(
      [
        ...trace.inputs.files.map((file) => NodePath.relative(this.#root, file)),
        ...trace.inputs.variables.map((name) => `${VARIABLE}${name}`),
      ].map((input) => [input, this.#hashInput(input)]),
    );
    const key = JSON.stringify([own, inputs]);
    const older = (this.#files.get(result.file) ?? []).filter(
      (record) => JSON.stringify([record.own, record.inputs]) !== key,
    );
    const record = { own, inputs, result, parts: [] };
    this.#files.set(result.file, [record, ...older].slice(0, RECORDS_PER_FILE));
  }

  #hashInput(input: string): string {
    if (!input.startsWith(VARIABLE)) return hashFile(NodePath.resolve(this.#root, input));
    const name = input.slice(VARIABLE.length);
    const value = name === ALL_NAMES ? Object.keys(this.#variables) : this.#variables[name];
    return NodeCrypto.hash("sha1", JSON.stringify(value) ?? "absent");
  }

  save(testFiles: ReadonlySet<string>): void {
    const places = new Map<string, number>();
    const parts: Part[] = [];
    const placeOf = (part: Part) => {
      const key = JSON.stringify(part);
      const known = places.get(key);
      if (known !== undefined) return known;
      places.set(key, parts.length);
      return parts.push(part) - 1;
    };
    const files = [...this.#files]
      .filter(([file]) => testFiles.has(file))
      .map(([file, records]) => [
        file,
        records.map(({ own, inputs, result }) => ({ parts: own.map(placeOf), inputs, result })),
      ]);
    const saved: SavedRecords = {
      key: this.#key,
      parts,
      files: Object.fromEntries(files),
      unknown: Object.fromEntries([...this.#unknown].filter(([file]) => testFiles.has(file))),
    };
    const file = recordsFile(this.#directory);
    NodeFS.mkdirSync(this.#directory, { recursive: true });
    // A run that is cancelled now must not leave half a file.
    NodeFS.writeFileSync(`${file}.${process.pid}`, JSON.stringify(saved));
    NodeFS.renameSync(`${file}.${process.pid}`, file);
  }
}

function matches(tree: FunctionNode | undefined, [, ...pathsAndHashes]: Part): boolean {
  if (!tree) return false;
  for (let at = 0; at < pathsAndHashes.length; at += 2) {
    const steps = pathsAndHashes[at]?.split(".").filter(Boolean) ?? [];
    let node: FunctionNode | undefined = tree;
    for (const step of steps) node = node?.children[Number(step)];
    if (node?.hash !== pathsAndHashes[at + 1]) return false;
  }
  return true;
}

/** Finds the functions that ran in the trees, each with all functions around it. */
export function coveredParts(ranges: readonly number[], segments: readonly Segment[]): Part[] {
  const covered = new Map<Segment, Map<string, string>>();
  for (let at = 0; at < ranges.length; at += 2) {
    const start = ranges[at] ?? 0;
    const end = ranges[at + 1] ?? 0;
    const segment = findAt(segments, start);
    // The range of the whole script is in no segment.
    if (!segment || end > segment.end) continue;
    const hashes = covered.get(segment) ?? new Map<string, string>();
    covered.set(segment, hashes);
    let node: FunctionNode = segment.tree;
    let place = "";
    for (;;) {
      hashes.set(place, node.hash);
      const index = node.children.findIndex(
        (child) => child.start + segment.start <= start && end <= child.end + segment.start,
      );
      const child = node.children[index];
      if (!child) break;
      node = child;
      place += `.${index}`;
    }
  }
  return [...covered].map(([{ name }, hashes]) => [
    name,
    ...[...hashes].sort(([a], [b]) => (a < b ? -1 : 1)).flat(),
  ]);
}

function findAt(segments: readonly Segment[], position: number): Segment | undefined {
  let low = 0;
  let high = segments.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if ((segments[middle]?.start ?? 0) <= position) low = middle;
    else high = middle - 1;
  }
  const found = segments[low];
  return found && found.start <= position && position < found.end ? found : undefined;
}
