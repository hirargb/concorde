import type * as NodeInspector from "node:inspector";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { SyntaxNode } from "#selection/parser";
import { ProjectError } from "#shared/errors";
import { requireFromVitest } from "#shared/projectRequire";

import type { VitestCoverageOptions } from "./options.ts";

export type Metric = "lines" | "functions" | "statements" | "branches";

export interface CoverageSummary {
  readonly data: Readonly<
    Record<Metric, { readonly total: number; readonly covered: number; readonly pct: number }>
  >;
}

/** Coverage in the format of istanbul, which the reports of all common tools read. */
export interface CoverageMap {
  merge(other: unknown): void;
  files(): string[];
  filter(isKept: (file: string) => boolean): void;
  fileCoverageFor(file: string): { toSummary(): CoverageSummary };
  getCoverageSummary(): CoverageSummary;
  toJSON(): object;
}

interface Report {
  execute(context: unknown): void;
}

/** The packages that vitest itself uses for its coverage, from the tested project. */
export interface CoverageLibraries {
  readonly createMap: () => CoverageMap;
  readonly createContext: (options: object) => unknown;
  readonly createReport: (name: string, options: object) => Report | Promise<Report>;
  readonly mergeScripts: (
    scripts: readonly { readonly functions: readonly NodeInspector.Profiler.FunctionCoverage[] }[],
  ) => { readonly functions: readonly NodeInspector.Profiler.FunctionCoverage[] };
  readonly toIstanbul: (options: {
    readonly code: string;
    readonly sourceMap: unknown;
    readonly ast: SyntaxNode;
    readonly coverage: { readonly url: string; readonly functions: readonly unknown[] };
    readonly wrapperLength: number;
    readonly ignoreClassMethods: readonly string[];
    readonly ignoreNode?: (node: SyntaxNode, type: string) => boolean | string;
  }) => Promise<object>;
  readonly defaults: VitestCoverageOptions;
}

export async function loadCoverageLibraries(root: string): Promise<CoverageLibraries> {
  const vitest = requireFromVitest(root);
  const { version } = vitest("vitest/package.json");
  if (Number.parseInt(version, 10) < 4) {
    throw new ProjectError("--coverage needs vitest 4 or newer, because vitest 3 counts otherwise");
  }
  const project = NodeModule.createRequire(NodePath.join(root, "package.json"));
  let provider: NodeJS.Require;
  try {
    provider = NodeModule.createRequire(project.resolve("@vitest/coverage-v8/package.json"));
  } catch {
    throw new ProjectError("--coverage needs the package @vitest/coverage-v8, as in vitest");
  }
  // Vitest 5 has its own copies of the istanbul packages.
  const load = async (...names: string[]) => {
    for (const name of names) {
      try {
        const module = await import(NodeURL.pathToFileURL(provider.resolve(name)).href);
        return { ...module.default, ...module, default: module.default };
      } catch (error) {
        if (Object(error).code !== "MODULE_NOT_FOUND") throw error;
      }
    }
    throw new ProjectError(`--coverage does not find ${names.join(" or ")}`);
  };
  const [maps, reports, v8, converter, config] = await Promise.all([
    load("@vitest/istanbul-lib-coverage", "istanbul-lib-coverage"),
    load("@vitest/istanbul-lib-report", "istanbul-lib-report"),
    load("@bcoe/v8-coverage"),
    load("ast-v8-to-istanbul"),
    import(NodeURL.pathToFileURL(vitest.resolve("vitest/config")).href),
  ]);
  const createReport = reports.createAsync ?? (await load("istanbul-reports")).create;
  return {
    createMap: () => maps.createCoverageMap({}),
    createContext: (options) => reports.createContext(options),
    createReport: (name, options) => createReport(name, options),
    mergeScripts: (scripts) => v8.mergeScriptCovs(scripts),
    toIstanbul: (options) => converter.default(options),
    defaults: config.coverageConfigDefaults,
  };
}
