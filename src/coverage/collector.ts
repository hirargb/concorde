import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import type { BlockCoverage } from "./blockCounts.ts";
import type { Bundle } from "../project/bundle.ts";
import type { ProjectConfig } from "../project/config.ts";
import type { Esbuild } from "../project/esbuild.ts";
import { requireFromVitest } from "../projectRequire.ts";
import { findModules } from "../selection/functionTree.ts";
import { loadParser, type Parse } from "../selection/parser.ts";
import { type CoverageLibraries, type CoverageMap, loadCoverageLibraries } from "./libraries.ts";
import { findWrappers, restoreModules } from "./originalTree.ts";
import { type CoverageOptions, createFileFilter, readCoverageOptions } from "./options.ts";

interface RawSourceMap {
  readonly sources: readonly string[];
}

const SCRIPT = /\.[mc]?[jt]sx?$/;
const LOADERS: Readonly<Record<string, string>> = { ".tsx": "tsx", ".jsx": "jsx", ".js": "jsx" };

/** Joins the coverage of all projects and of the files that vitest ran. */
export class CoverageCollector {
  readonly options: CoverageOptions;
  readonly map: CoverageMap;
  readonly libraries: CoverageLibraries;
  readonly #root: string;
  readonly #esbuild: Esbuild;
  readonly #parse: Parse;
  readonly #isCounted: (file: string) => boolean;

  private constructor(
    root: string,
    esbuild: Esbuild,
    libraries: CoverageLibraries,
    options: CoverageOptions,
    parse: Parse,
  ) {
    this.#root = root;
    this.#esbuild = esbuild;
    this.libraries = libraries;
    this.options = options;
    this.map = libraries.createMap();
    this.#parse = parse;
    this.#isCounted = createFileFilter(root, options);
  }

  static async create(
    root: string,
    esbuild: Esbuild,
    given: Readonly<Record<string, unknown>>,
    configs: readonly ProjectConfig[],
  ): Promise<CoverageCollector> {
    const ownFiles = configs.flatMap(({ include, setupFiles }) => [
      ...include,
      ...setupFiles.map((file) => path.relative(root, file)),
    ]);
    const libraries = await loadCoverageLibraries(root);
    const options = readCoverageOptions(root, given, ownFiles, libraries);
    return new CoverageCollector(root, esbuild, libraries, options, await loadParser(root));
  }

  /** Adds what the processes counted in the bundle of one project. */
  async addBundle(
    projectRoot: string,
    { code, sourceMap, modules }: Bundle,
    counts: readonly BlockCoverage[],
  ): Promise<void> {
    const [first] = counts;
    if (!sourceMap || !first) return;
    const { functions } = this.libraries.mergeScripts(counts);
    const kept = findModules(code, modules).filter(({ name }) =>
      this.#isCounted(path.resolve(projectRoot, name)),
    );
    const map: RawSourceMap = JSON.parse(sourceMap);
    const sources = map.sources.map((source) => path.resolve(projectRoot, source));
    await this.#add(
      keepOnly(code, kept),
      { ...map, sources: sources.map((source) => pathToFileURL(source).href) },
      pathToFileURL(path.join(projectRoot, "ffci.js")).href,
      functions,
      first.offset,
      findWrappers(code),
    );
  }

  /** Adds the files that no test loaded, when the config names the files that belong there. */
  async addUntested(): Promise<void> {
    const { include, exclude } = this.options;
    if (!include) return;
    const { globSync } = requireFromVitest(this.#root)("tinyglobby");
    const found: string[] = globSync(include, {
      cwd: this.#root,
      ignore: exclude,
      absolute: true,
      dot: true,
      onlyFiles: true,
    });
    const tested = new Set(this.map.files());
    const untested = found.filter(
      (file) => SCRIPT.test(file) && !tested.has(file) && this.#isCounted(file),
    );
    for (const file of untested) {
      const { code, map } = await this.#esbuild.transform(fs.readFileSync(file, "utf8"), {
        loader: LOADERS[path.extname(file)] ?? "ts",
        sourcemap: "external",
        sourcefile: file,
        target: "esnext",
        format: "esm",
        jsx: "automatic",
      });
      const url = pathToFileURL(file).href;
      await this.#add(code, { ...JSON.parse(map), sources: [url] }, url, [], 0);
    }
  }

  async #add(
    code: string,
    sourceMap: unknown,
    url: string,
    functions: readonly unknown[],
    wrapperLength: number,
    wrappers: ReadonlySet<string> = new Set(),
  ): Promise<void> {
    const added = this.libraries.createMap();
    added.merge(
      await this.libraries.toIstanbul({
        code,
        sourceMap,
        ast: restoreModules(this.#parse(code), wrappers),
        coverage: { url, functions },
        wrapperLength,
        ignoreClassMethods: this.options.ignoreClassMethods,
      }),
    );
    added.filter(this.#isCounted);
    this.map.merge(added);
  }
}

/** Replaces all other text with spaces, so that the positions stay the same. */
function keepOnly(
  code: string,
  ranges: readonly { readonly start: number; readonly end: number }[],
): string {
  const blank = (from: number, to?: number) => code.slice(from, to).replace(/[^\n]/g, " ");
  let result = "";
  for (const { start, end } of ranges) {
    result += blank(result.length, start) + code.slice(start, end);
  }
  return result + blank(result.length);
}
