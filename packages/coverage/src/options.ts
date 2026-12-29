import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProjectError } from "#shared/errors";
import { requireFromVitest } from "#shared/projectRequire";

import type { CoverageLibraries, Metric } from "./libraries.ts";

export type Limits = Partial<Record<Metric, number>>;

export interface CoverageOptions {
  readonly reportsDirectory: string;
  readonly reporters: readonly (readonly [name: string, options: object])[];
  /** Without it, only the files that a test loaded are in the report. */
  readonly include: readonly string[] | null;
  readonly exclude: readonly string[];
  readonly limits: Limits;
  readonly isPerFile: boolean;
  readonly watermarks: unknown;
  readonly skipFull: boolean;
  readonly reportOnFailure: boolean;
  readonly ignoreClassMethods: readonly string[];
}

/** The options of vitest that this tool reads, after the defaults of vitest. */
export interface VitestCoverageOptions {
  readonly provider: string;
  readonly reportsDirectory: string;
  readonly reporter: string | readonly (string | readonly [string, object?])[];
  readonly include?: readonly string[] | null;
  readonly exclude: readonly string[];
  readonly thresholds?: Readonly<Record<string, unknown>>;
  readonly watermarks: unknown;
  readonly skipFull: boolean;
  readonly reportOnFailure: boolean;
  readonly ignoreClassMethods?: readonly string[];
}

const METRICS: readonly Metric[] = ["lines", "functions", "statements", "branches"];
const KNOWN_LIMITS = new Set<string>([...METRICS, "perFile", "100"]);
/** An option that is ignored could show a wrong number, so an unknown one stops the run. */
const KNOWN = new Set([
  ...["enabled", "provider", "reportsDirectory", "reporter", "include", "exclude", "thresholds"],
  ...["watermarks", "skipFull", "reportOnFailure", "ignoreClassMethods", "clean", "cleanOnRerun"],
  ...["processingConcurrency", "excludeAfterRemap", "allowExternal", "autoAttachSubprocess"],
]);

export function readCoverageOptions(
  root: string,
  given: Readonly<Record<string, unknown>>,
  /** The files that vitest never counts: the tests, the setup files and the config. */
  ownFiles: readonly string[],
  { defaults }: CoverageLibraries,
): CoverageOptions {
  const set = Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined));
  const options: VitestCoverageOptions = Object.assign({}, defaults, set);
  const unknown = Object.keys(set).filter((name) => !KNOWN.has(name));
  const isOn = (name: string) => set[name] === true;
  unknown.push(...["allowExternal", "autoAttachSubprocess"].filter(isOn));
  if (options.provider !== "v8") unknown.push(`provider "${options.provider}"`);
  const thresholds = options.thresholds ?? {};
  unknown.push(
    ...Object.keys(thresholds)
      .filter((name) => !KNOWN_LIMITS.has(name) && thresholds[name])
      .map((name) => `thresholds["${name}"]`),
  );
  if (unknown.length > 0) {
    throw new ProjectError(`--coverage lacks what the config uses: ${unknown.join(", ")}`);
  }
  const limitOf = (metric: Metric) => (thresholds["100"] ? 100 : thresholds[metric]);
  const limits = METRICS.map((metric) => [metric, limitOf(metric)] as const);
  return {
    reportsDirectory: NodePath.resolve(root, options.reportsDirectory),
    reporters: [options.reporter]
      .flat()
      .map((entry) => (typeof entry === "string" ? [entry, {}] : [entry[0], entry[1] ?? {}])),
    include: options.include ?? null,
    exclude: [
      ...options.exclude,
      ...ownFiles,
      "{vitest,vite}.config.*",
      "**/virtual:*",
      "**/__x00__*",
      "**/node_modules/**",
    ],
    limits: Object.fromEntries(limits.filter(([, limit]) => typeof limit === "number")),
    isPerFile: thresholds["perFile"] === true,
    watermarks: options.watermarks,
    skipFull: options.skipFull,
    reportOnFailure: options.reportOnFailure,
    ignoreClassMethods: options.ignoreClassMethods ?? [],
  };
}

type Matcher = (file: string) => boolean;

/** Says if a file of the project belongs in the report, with the pattern library of vitest. */
export function createFileFilter(root: string, { include, exclude }: CoverageOptions): Matcher {
  const picomatch: (patterns: readonly string[], options: object) => Matcher =
    requireFromVitest(root)("picomatch");
  const isExcluded = picomatch(exclude, { dot: true });
  const isIncluded = include ? picomatch(include, { dot: true, ignore: exclude }) : () => true;
  return (file) => {
    const name = NodePath.relative(root, file);
    // The bundle has parts that are not files.
    return (
      !name.startsWith("..") && !isExcluded(name) && isIncluded(name) && NodeFS.existsSync(file)
    );
  };
}
