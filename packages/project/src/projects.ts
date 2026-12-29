import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProjectError } from "#shared/errors";
import { requireFromVitest } from "#shared/projectRequire";

import { toProjectConfig, type ProjectConfig } from "./config.ts";
import type { Esbuild } from "./esbuild.ts";
import {
  defaultExcludeOf,
  findConfigFile,
  readVitestConfig,
  rejectUnsupported,
  type VitestConfig,
} from "./vitestConfig.ts";

/** One suite with its own settings. A config without `test.projects` is one project. */
export interface Project {
  /** Null when the config has only one project. */
  readonly name: string | null;
  readonly root: string;
  readonly config: ProjectConfig;
  /** Why only vitest can run this project. Null when this tool can. */
  readonly problem: string | null;
}

export interface Projects {
  readonly projects: readonly Project[];
  /** The option `test.coverage`, which only the main config can have. */
  readonly coverage: Readonly<Record<string, unknown>>;
}

/** An entry of `test.projects`: a pattern for folders or config files, or a config. */
type Entry =
  | string
  | ProjectEntry
  | Promise<ProjectEntry>
  | (() => ProjectEntry | Promise<ProjectEntry>);
interface ProjectEntry extends VitestConfig {
  readonly extends?: boolean | string;
}

interface Vite {
  mergeConfig(base: object, more: object): VitestConfig;
}
interface Tinyglobby {
  globSync(
    patterns: readonly string[],
    options: {
      readonly cwd: string;
      readonly onlyFiles: boolean;
      readonly ignore: readonly string[];
    },
  ): string[];
}

const IGNORED = ["**/node_modules/**", "**/.*/**"];

export async function loadProjects(
  root: string,
  esbuild: Esbuild,
  configFile?: string,
): Promise<Projects> {
  const require = requireFromVitest(root);
  const { version } = require("vitest/package.json");
  const defaultExclude = defaultExcludeOf(version);
  const read = (file: string) => readVitestConfig(file, esbuild, defaultExclude);
  const main = await read(findConfigFile(root, configFile));
  const entries = main.test?.["projects"];
  const coverage = Object(main.test?.["coverage"] ?? {});
  if (entries === undefined) {
    await rejectUnsupported(main);
    const config = toProjectConfig(root, main, defaultExclude);
    return { projects: [{ name: null, root, config, problem: null }], coverage };
  }
  if (!Array.isArray(entries)) throw new ProjectError("test.projects is not a list");

  const { mergeConfig }: Vite = require("vite");
  const create = async (
    { root: ownRoot, ...config }: VitestConfig,
    directory: string,
    name: string,
  ) => {
    const projectRoot = NodePath.resolve(directory, ownRoot ?? ".");
    if (config.test?.["projects"] !== undefined) {
      throw new ProjectError(`the project ${name} has projects of its own`);
    }
    // Vitest gives the variables of the main config to every project.
    const env = { ...main.test?.env, ...config.test?.env };
    const test: VitestConfig["test"] = { ...config.test, env };
    const label = test["name"] ?? name;
    const project = {
      name: String(typeof label === "object" ? Object(label).label : label),
      root: projectRoot,
    };
    try {
      await rejectUnsupported(config);
      const own = toProjectConfig(projectRoot, { ...config, test }, defaultExclude);
      return { ...project, config: own, problem: null };
    } catch (error) {
      if (!(error instanceof ProjectError)) throw error;
      // The other projects still run here. This one needs only the options that find its files.
      const { include, exclude, dir } = test;
      const files = Object.entries({ include, exclude, dir }).filter(([, value]) => value);
      const own = toProjectConfig(projectRoot, { test: Object.fromEntries(files) }, defaultExclude);
      return { ...project, config: own, problem: error.message };
    }
  };
  const withoutProjects = ({ test = {}, ...config }: VitestConfig): VitestConfig => {
    const { projects: _projects, name: _name, ...own } = test as Record<string, unknown>;
    return { ...config, test: own };
  };

  const projects: Project[] = [];
  for (const [index, entry] of (entries as Entry[]).entries()) {
    if (typeof entry === "string") {
      for (const file of findConfigs(root, require("tinyglobby"), entry)) {
        const directory = NodePath.dirname(file);
        const config = NodeFS.existsSync(file) ? await read(file) : {};
        projects.push(await create(config, directory, nameOfPackage(directory)));
      }
      continue;
    }
    const { extends: base, ...own } = await (typeof entry === "function" ? entry() : entry);
    const parent =
      base === true
        ? withoutProjects(main)
        : typeof base === "string"
          ? withoutProjects(await read(NodePath.resolve(root, base)))
          : null;
    const config = parent ? mergeConfig(parent, own) : own;
    projects.push(await create(config, root, String(index)));
  }
  const names = projects.map(({ name }) => name);
  const repeated = names.find((name, index) => names.indexOf(name) !== index);
  if (repeated !== undefined) throw new ProjectError(`two projects have the name ${repeated}`);
  if (projects.length === 0) throw new ProjectError("test.projects matches nothing");
  return { projects, coverage };
}

/** The config files that a pattern stands for. A folder without a config is a project too. */
function findConfigs(root: string, { globSync }: Tinyglobby, pattern: string): string[] {
  const relative = pattern.replace("<rootDir>", root).replace(/^\.\//, "");
  const isPattern = /[*?{}[\]()!]/.test(relative);
  const found = isPattern
    ? globSync([relative], { cwd: root, onlyFiles: false, ignore: IGNORED })
    : [relative];
  if (!isPattern && !NodeFS.existsSync(NodePath.resolve(root, relative))) {
    throw new ProjectError(`test.projects names ${pattern}, which does not exist`);
  }
  return found
    .map((name) => NodePath.resolve(root, name))
    .sort()
    .map((file) => {
      if (!NodeFS.statSync(file).isDirectory()) return file;
      try {
        return findConfigFile(file);
      } catch {
        return NodePath.join(file, "vitest.config.ts");
      }
    });
}

function nameOfPackage(directory: string): string {
  try {
    const { name } = JSON.parse(
      NodeFS.readFileSync(NodePath.join(directory, "package.json"), "utf8"),
    );
    if (typeof name === "string") return name;
  } catch {
    // Without a package.json, vitest uses the name of the folder too.
  }
  return NodePath.basename(directory);
}
