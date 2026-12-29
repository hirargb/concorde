import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { ProjectError } from "#shared/errors";

import type { Esbuild, Plugin } from "./esbuild.ts";

export interface Alias {
  readonly find: string | RegExp;
  readonly replacement: string;
}
type AliasOption = readonly Alias[] | Readonly<Record<string, string>>;

export interface WorkersPoolOptions {
  readonly main?: string;
  readonly isolatedStorage?: boolean;
  readonly wrangler?: { readonly configPath?: string; readonly environment?: string };
  readonly miniflare?: Readonly<Record<string, unknown>>;
  readonly [option: string]: unknown;
}

export interface VitestConfig {
  readonly root?: string;
  readonly plugins?: readonly unknown[];
  readonly resolve?: { readonly alias?: AliasOption; readonly conditions?: readonly string[] };
  readonly define?: Readonly<Record<string, unknown>>;
  readonly oxc?: { readonly jsx?: { readonly importSource?: string } };
  readonly esbuild?: { readonly jsxImportSource?: string };
  readonly test?: {
    readonly include?: readonly string[];
    readonly exclude?: readonly string[];
    readonly dir?: string;
    readonly globals?: boolean;
    readonly environment?: string;
    readonly environmentOptions?: Readonly<Record<string, unknown>>;
    readonly setupFiles?: string | readonly string[];
    readonly alias?: AliasOption;
    readonly env?: Readonly<Record<string, string>>;
    readonly testTimeout?: number;
    readonly hookTimeout?: number;
    readonly clearMocks?: boolean;
    readonly mockReset?: boolean;
    readonly restoreMocks?: boolean;
    readonly retry?: unknown;
    readonly unstubEnvs?: boolean;
    readonly unstubGlobals?: boolean;
    readonly poolOptions?: { readonly workers?: WorkersPoolOptions };
    readonly [option: string]: unknown;
  };
}

const CONFIG_FILES = ["vitest.config", "vite.config"].flatMap((name) =>
  ["ts", "mts", "cts", "js", "mjs", "cjs"].map((extension) => `${name}.${extension}`),
);

const SUPPORTED_OPTIONS = [
  "include",
  "exclude",
  "dir",
  "globals",
  "environment",
  "environmentOptions",
  "setupFiles",
  "alias",
  "env",
  "testTimeout",
  "hookTimeout",
  "clearMocks",
  "mockReset",
  "restoreMocks",
  "retry",
  "unstubEnvs",
  "unstubGlobals",
  "poolOptions",
];

/** Options about output, speed or type tests. They cannot change whether a test passes here. */
const OPTIONS_WITHOUT_EFFECT = [
  "allowOnly",
  "benchmark",
  "cache",
  "coverage",
  "css",
  "deps",
  "fileParallelism",
  "forceRerunTriggers",
  "hideSkippedTests",
  "isolate",
  "logHeapUsage",
  "maxConcurrency",
  "maxWorkers",
  "minWorkers",
  "name",
  "onConsoleLog",
  "open",
  "outputFile",
  "pool",
  "reporters",
  "server",
  "silent",
  "slowTestThreshold",
  "teardownTimeout",
  "typecheck",
  "ui",
  "watch",
];

/** Plugins whose work esbuild does itself: JSX, and the paths of tsconfig.json. */
const PLUGINS_WITHOUT_EFFECT = /^vite:react|^vite-tsconfig-paths$/;

const isSet = (value: unknown) =>
  value !== undefined &&
  value !== null &&
  value !== false &&
  !(Array.isArray(value) && value.length === 0);

/** Gives the config functions of vitest, without the Vite server that the real ones load. */
const configFunctions = (defaultExclude: readonly string[]): Plugin => ({
  name: "config-functions",
  setup(build) {
    build.onResolve({ filter: /^(?:@cloudflare\/vitest-pool-workers|vitest)\/config$/ }, () => ({
      path: "config-functions",
      namespace: "ffci",
    }));
    build.onLoad({ filter: /.*/, namespace: "ffci" }, () => ({
      contents: `
        export const defineConfig = (config) => config;
        export const defineProject = defineConfig;
        export const defineWorkersConfig = defineConfig;
        export const defineWorkersProject = defineConfig;
        export const defaultInclude = ${JSON.stringify(DEFAULT_INCLUDE)};
        export const defaultExclude = ${JSON.stringify(defaultExclude)};
        export const configDefaults = {
          include: defaultInclude, exclude: defaultExclude, coverage: { exclude: [] },
        };
        export const readD1Migrations = (directory) =>
          __projectRequire("@cloudflare/vitest-pool-workers/config").readD1Migrations(directory);
      `,
    }));
  },
});

export const DEFAULT_INCLUDE = ["**/*.{test,spec}.?(c|m)[jt]s?(x)"];

/** Vitest 4 made this list shorter. */
export function defaultExcludeOf(vitestVersion: string): readonly string[] {
  const always = ["**/node_modules/**", "**/.git/**"];
  if (Number.parseInt(vitestVersion, 10) >= 4) return always;
  return [
    ...always,
    "**/dist/**",
    "**/cypress/**",
    "**/.{idea,cache,output,temp}/**",
    "**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,tsup,build,eslint,prettier}.config.*",
  ];
}

export async function readVitestConfig(
  file: string,
  esbuild: Esbuild,
  defaultExclude: readonly string[],
): Promise<VitestConfig> {
  const { outputFiles } = await esbuild.build({
    entryPoints: [file],
    bundle: true,
    packages: "external",
    write: false,
    format: "esm",
    platform: "node",
    logLevel: "silent",
    define: {
      "import.meta.url": JSON.stringify(NodeURL.pathToFileURL(file).href),
      "import.meta.dirname": JSON.stringify(NodePath.dirname(file)),
      "import.meta.filename": JSON.stringify(file),
      __dirname: JSON.stringify(NodePath.dirname(file)),
      __filename: JSON.stringify(file),
    },
    plugins: [configFunctions(defaultExclude)],
  });
  const exported = await importSource(file, outputFiles[0]?.text ?? "");
  const config: VitestConfig | undefined = await (typeof exported === "function"
    ? exported({ mode: "test", command: "serve" })
    : exported);
  if (!config) throw new ProjectError(`${file} has no default export`);
  return config;
}

let importedSources = 0;

/**
 * Imports a text as if it were the file, so that its imports resolve from there. A config is always
 * loaded as an ES module, because some Vite plugins export something else to require().
 */
async function importSource(file: string, source: string): Promise<unknown> {
  // The number makes each import new, because Node keeps the modules by their address.
  const url = `${NodeURL.pathToFileURL(file).href}?ffci=${importedSources++}`;
  const declaresRequire = /\b(?:const|let|var|function)\s+require\b/.test(source);
  const header = [
    `import { createRequire as __createRequire } from "node:module";`,
    `const __projectRequire = __createRequire(${JSON.stringify(file)});`,
    declaresRequire ? "" : "const require = __projectRequire;",
  ].join(" ");
  const hooks = NodeModule.registerHooks({
    load: (address, context, nextLoad) =>
      address === url
        ? { format: "module", source: `${header}\n${source}`, shortCircuit: true }
        : nextLoad(address, context),
  });
  try {
    const module: { readonly default?: unknown } = await import(url);
    return module.default;
  } finally {
    hooks.deregister();
  }
}

export function findConfigFile(root: string, configFile?: string): string {
  if (configFile !== undefined) return NodePath.resolve(root, configFile);
  const file = CONFIG_FILES.map((name) => NodePath.join(root, name)).find(NodeFS.existsSync);
  if (file) return file;
  throw new ProjectError(`no vitest config in ${root}`);
}

/** An option that is ignored could make a broken test pass, so an unknown one stops the run. */
export async function rejectUnsupported({ plugins = [], define, test = {} }: VitestConfig) {
  const known = new Set([...SUPPORTED_OPTIONS, ...OPTIONS_WITHOUT_EFFECT]);
  const options = Object.keys(test).filter((key) => !known.has(key) && isSet(test[key]));
  const resolved: unknown[] = await Promise.all(plugins.flat(Number.POSITIVE_INFINITY));
  const pluginNames = resolved
    .flat(Number.POSITIVE_INFINITY)
    .filter((plugin) => typeof plugin === "object" && plugin !== null)
    .map((plugin) => String(Reflect.get(plugin, "name")))
    .filter((name) => !PLUGINS_WITHOUT_EFFECT.test(name));
  const unsupported = [
    ...options.map((name) => `test.${name}`),
    ...pluginNames.map((name) => `the plugin ${name}`),
    ...(define && Object.keys(define).length > 0 ? ["define"] : []),
  ];
  if (unsupported.length > 0) {
    throw new ProjectError(`the vitest config uses what ffci lacks: ${unsupported.join(", ")}`);
  }
}

export function toAliases(...options: readonly (AliasOption | undefined)[]): Alias[] {
  return options.flatMap((option = []) =>
    isAliasList(option)
      ? option.map(({ find, replacement }) => ({ find, replacement }))
      : Object.entries(option).map(([find, replacement]) => ({ find, replacement })),
  );
}

const isAliasList = (option: AliasOption): option is readonly Alias[] => Array.isArray(option);
