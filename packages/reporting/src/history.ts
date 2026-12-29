import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { RunReport } from "#runner/runTests";
import { labelOf } from "#shared/results";

import type { CodeVersion } from "./git.ts";

/** One run of the tests, small enough to keep hundreds of them. */
export interface TestRunEntry {
  readonly kind: "tests";
  readonly at: string;
  readonly code: CodeVersion | null;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly passed: number;
  /** The files that really ran, with their time. */
  readonly files: Readonly<Record<string, number>>;
  readonly failed: readonly string[];
  /** The tests that passed only after another try. */
  readonly retried: readonly string[];
}

/** One run of all steps. */
export interface PipelineEntry {
  readonly kind: "steps";
  readonly at: string;
  readonly code: CodeVersion | null;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly steps: readonly {
    readonly name: string;
    readonly status: string;
    readonly durationMs: number;
    readonly cpuMs: number | null;
  }[];
}

export type HistoryEntry = TestRunEntry | PipelineEntry;

const MAX_ENTRIES = 1_000;

const historyFile = (cache: string) => NodePath.join(cache, "history.jsonl");

export const testName = (file: string, name: string) => `${file} > ${name}`;

export function toHistoryEntry(report: RunReport, code: CodeVersion | null): TestRunEntry {
  const ran = report.files.filter(({ isReused }) => !isReused);
  const namesWhere = (matches: (test: (typeof ran)[number]["tests"][number]) => boolean) =>
    ran.flatMap((result) =>
      result.tests.filter(matches).map(({ name }) => testName(labelOf(result), name)),
    );
  return {
    kind: "tests",
    at: new Date().toISOString(),
    code,
    ok: report.ok,
    durationMs: Math.round(report.totalMs),
    passed: report.counts.passed,
    files: Object.fromEntries(
      ran.map((result) => [labelOf(result), Math.round(result.durationMs)]),
    ),
    failed: [
      ...namesWhere(({ status }) => status === "failed"),
      ...ran.filter(({ error }) => error !== null).map(labelOf),
    ],
    retried: namesWhere(({ status, retries = 0 }) => status === "passed" && retries > 0),
  };
}

/** The history is only for people, so a problem with it never fails a run. */
export function addToHistory(cache: string, entry: HistoryEntry): void {
  try {
    NodeFS.mkdirSync(cache, { recursive: true });
    // One short write at the end of the file, so two runs at the same time do not mix their lines.
    NodeFS.appendFileSync(historyFile(cache), `${JSON.stringify(entry)}\n`);
    const entries = readHistory(cache);
    if (entries.length <= MAX_ENTRIES * 1.2) return;
    const lines = entries.slice(-MAX_ENTRIES).map((kept) => JSON.stringify(kept));
    NodeFS.writeFileSync(historyFile(cache), `${lines.join("\n")}\n`);
  } catch {
    // The next run has one entry less.
  }
}

/** The oldest entry is first. A line that cannot be read is left out. */
export function readHistory(cache: string): HistoryEntry[] {
  let text = "";
  try {
    text = NodeFS.readFileSync(historyFile(cache), "utf8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((line) => {
    try {
      const entry: HistoryEntry | null = JSON.parse(line);
      return entry?.kind === "tests" || entry?.kind === "steps" ? [entry] : [];
    } catch {
      return [];
    }
  });
}

export interface FlakyTest {
  readonly name: string;
  /** How often it failed and passed on the same code, or passed only after another try. */
  readonly times: number;
  readonly lastAt: string;
}

/** A test is flaky when the same code gave a failure and a pass. */
export function findFlakyTests(entries: readonly HistoryEntry[]): FlakyTest[] {
  const found = new Map<string, { times: number; lastAt: string }>();
  const add = (name: string, at: string) => {
    const known = found.get(name);
    found.set(name, { times: (known?.times ?? 0) + 1, lastAt: at });
  };
  const byCode = new Map<string, TestRunEntry[]>();
  for (const entry of entries) {
    if (entry.kind !== "tests") continue;
    for (const name of entry.retried) add(name, entry.at);
    if (entry.code) byCode.set(entry.code.id, [...(byCode.get(entry.code.id) ?? []), entry]);
  }
  for (const runs of byCode.values()) {
    for (const name of new Set(runs.flatMap(({ failed }) => failed))) {
      const file = name.split(" > ")[0] ?? name;
      const ran = runs.filter(({ files }) => file in files);
      const failures = ran.filter(({ failed }) => failed.includes(name));
      if (failures.length < ran.length) for (const { at } of failures) add(name, at);
    }
  }
  return [...found]
    .map(([name, { times, lastAt }]) => ({ name, times, lastAt }))
    .sort((a, b) => b.times - a.times || (a.name < b.name ? -1 : 1));
}
