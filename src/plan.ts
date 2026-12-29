import * as fs from "node:fs";
import * as path from "node:path";

import type { UsedPath } from "./d1/history.ts";
import type { FileResult } from "./results.ts";

/** A new version of this tool may run files that the old one could not. */
export const { version: TOOL_VERSION }: { version: string } = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, "../package.json"), "utf8"),
);

const MAX_PATHS = 16;

/**
 * What the last run learned. It changes the order and the speed of the next run and never a result,
 * so a file that is missing, broken or from another version is ignored.
 */
export interface Plan {
  readonly durationsMs: Readonly<Record<string, number>>;
  /** The migrations that several test files start with, as lists of statements. */
  readonly statementPaths: readonly (readonly string[])[];
  /** The files that failed here and passed in vitest, with the hash of their text at that time. */
  readonly vitestFiles: Readonly<Record<string, string>>;
}

interface SavedPlan extends Plan {
  readonly version: string;
}

export const NO_PLAN: Plan = { durationsMs: {}, statementPaths: [], vitestFiles: {} };

const planFile = (directory: string) => path.join(directory, "plan.json");

const isStatementPath = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((statement) => typeof statement === "string");

export function readPlan(directory: string): Plan {
  try {
    const plan: Partial<SavedPlan> | null = JSON.parse(
      fs.readFileSync(planFile(directory), "utf8"),
    );
    const { version, durationsMs, statementPaths, vitestFiles } = plan ?? {};
    if (version !== TOOL_VERSION) return NO_PLAN;
    if (typeof durationsMs !== "object" || durationsMs === null) return NO_PLAN;
    if (!Array.isArray(statementPaths) || !statementPaths.every(isStatementPath)) return NO_PLAN;
    if (typeof vitestFiles !== "object" || vitestFiles === null) return NO_PLAN;
    return { durationsMs, statementPaths, vitestFiles };
  } catch {
    return NO_PLAN;
  }
}

/** A run that left files out gives the previous plan too, so that it does not forget them. */
export function writePlan(
  directory: string,
  previous: Plan,
  results: readonly FileResult[],
  usedPaths: readonly UsedPath[],
  vitestFiles: Plan["vitestFiles"],
): void {
  const plan: SavedPlan = {
    version: TOOL_VERSION,
    durationsMs: {
      ...previous.durationsMs,
      ...Object.fromEntries(results.map(({ file, durationMs }) => [file, Math.round(durationMs)])),
    },
    statementPaths: selectSharedPaths([
      ...previous.statementPaths.map((statements) => ({ statements, uses: 2 })),
      ...usedPaths,
    ]),
    vitestFiles,
  };
  try {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(planFile(directory), JSON.stringify(plan));
  } catch {
    // The next run is slower without the plan, and its results are the same.
  }
}

/** Longest first. A new file has no time yet, so it runs early. */
export const orderByDuration = <File extends { readonly name: string }>(
  files: readonly File[],
  plan: Plan,
) => files.toSorted((a, b) => durationOf(plan, b.name) - durationOf(plan, a.name));

const durationOf = (plan: Plan, file: string) =>
  Number(plan.durationsMs[file] ?? Number.MAX_SAFE_INTEGER);

function selectSharedPaths(usedPaths: readonly UsedPath[]): (readonly string[])[] {
  const shared = new Map<string, UsedPath>();
  for (const { statements, uses } of usedPaths) {
    const key = JSON.stringify(statements);
    shared.set(key, { statements, uses: uses + (shared.get(key)?.uses ?? 0) });
  }
  const savedStatements = ({ statements, uses }: UsedPath) => statements.length * uses;
  return [...shared.values()]
    .filter(({ uses }) => uses > 1)
    .sort((a, b) => savedStatements(b) - savedStatements(a))
    .slice(0, MAX_PATHS)
    .map(({ statements }) => statements);
}
