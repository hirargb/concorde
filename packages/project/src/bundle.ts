import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { ProjectError } from "#shared/errors";

import type { ProjectConfig } from "./config.ts";
import { type Esbuild, type Plugin, unresolvedImports } from "./esbuild.ts";
import { expandGlobImports } from "./globImports.ts";
import { parseReloadKey, reloadKey, rewriteModuleUse } from "./moduleReloads.ts";
import type { TestFile } from "./testFiles.ts";
import type { Alias } from "./vitestConfig.ts";

export const BUNDLE_NAME = "ffci.js";
/** The bundle asks for a raw text file with this prefix, so no process parses megabytes of strings. */
export const RAW_PREFIX = "raw:";
/** The bundle asks for a module that does not exist with this prefix, when a file imports it. */
export const MISSING_PREFIX = "missing:";
const RELOAD_PREFIX = "ffci-reload:";
const IMPORT_META = {
  url: "__ffciUrl",
  dirname: "__ffciDirname",
  filename: "__ffciFilename",
} as const;
/** The names that a module without import.meta does not declare. */
export const MODULE_NAMES = Object.values(IMPORT_META);
/** The names that the bundle's code uses from outside. */
export const BUNDLE_PARAMETERS = ["__ffciRequire", "__ffciExports"] as const;

export interface Bundle {
  readonly code: string;
  readonly sourceMap: string | null;
  /** The names of the modules, as in the comments above their code. */
  readonly modules: readonly string[];
}

/** Large tools for Node that a test uses but that cannot be, or need not be, in a bundle. */
const LOADED_BY_NODE = [
  "@babel/core",
  "esbuild",
  "happy-dom",
  "jsdom",
  "miniflare",
  "typescript",
  "vite",
  "wrangler",
];
const TYPESCRIPT_LOADERS: Readonly<Record<string, string>> = {
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".jsx": "jsx",
};

/**
 * Compiles the app and every test file once, into one script. Each call of the script gives new
 * module instances, so every test file starts with clean module state without a second compile.
 */
export async function bundle(
  root: string,
  config: ProjectConfig,
  esbuild: Esbuild,
  files: readonly TestFile[],
  options: { readonly sourceMap?: boolean; readonly keepUnusedCode?: boolean } = {},
): Promise<Bundle> {
  const rewritten = new Set(
    files.filter(({ needsRewrite }) => needsRewrite).map(({ name }) => NodePath.join(root, name)),
  );
  const build = (missing: ReadonlySet<string>) =>
    esbuild.build({
      stdin: { contents: entrySource(root, config, files), resolveDir: root, loader: "js" },
      absWorkingDir: root,
      outfile: BUNDLE_NAME,
      bundle: true,
      write: false,
      metafile: true,
      // The only format in which a module may use await at its top level.
      format: "esm",
      target: "esnext",
      ...(config.worker ? WORKER_OPTIONS : nodeOptions(config)),
      define: {
        ...Object.fromEntries(
          Object.entries(IMPORT_META).map(([key, name]) => [`import.meta.${key}`, name]),
        ),
        "import.meta.vitest": "undefined",
        "import.meta.env": JSON.stringify(VITE_ENV),
        ...(config.worker && { "process.env.NODE_ENV": '"test"' }),
      },
      jsx: "automatic",
      jsxDev: true,
      ...(config.jsxImportSource && { jsxImportSource: config.jsxImportSource }),
      loader: { ".sql": "text", ".txt": "text", ".html": "text", ".css": "empty" },
      // Turns import() into a call that uses the modules inside the bundle.
      supported: { "dynamic-import": false },
      ...(options.keepUnusedCode && { treeShaking: false, ignoreAnnotations: true }),
      sourcemap: options.sourceMap ? "external" : false,
      sourcesContent: false,
      logLevel: "silent",
      plugins: [
        externalModules(missing, config.worker ? [] : LOADED_BY_NODE),
        rawImports,
        ...(rewritten.size > 0 ? [reloads] : []),
        ...(config.aliases.length > 0 ? [aliases(config.aliases)] : []),
        ...(config.jsxImportSource?.startsWith(".") ? [relativeJsxRuntime(root)] : []),
        importMeta(config.worker ? /\.(?:spec|test)\.[mc]?tsx?$/ : /\.[mc]?[jt]sx?$/, rewritten),
      ],
    });

  const { outputFiles, metafile } = await build(new Set()).catch((error: unknown) => {
    // Only the files that import a missing module may fail, so it is built as a module that throws.
    const missing = unresolvedImports(error);
    if (missing.size === 0) throw new ProjectError(`cannot compile the project: ${String(error)}`);
    return build(missing);
  });
  const output = (extension: string) =>
    outputFiles.find((file) => file.path.endsWith(extension))?.text ?? null;
  return {
    code: output(".js") ?? "",
    sourceMap: output(".map"),
    modules: Object.keys(metafile.inputs),
  };
}

const WORKER_OPTIONS = {
  platform: "browser",
  conditions: ["workerd", "worker", "browser"],
  mainFields: ["module", "main"],
};
const VITE_ENV = { MODE: "test", DEV: true, PROD: false, SSR: true, BASE_URL: "/" };

const nodeOptions = ({ conditions }: ProjectConfig) => ({
  platform: "node",
  // One script renames functions that share a name, and a test may read the name.
  keepNames: true,
  conditions: [...conditions, "development"],
});

function entrySource(root: string, config: ProjectConfig, files: readonly TestFile[]): string {
  const load = (file: string) => `() => import(${JSON.stringify(file)})`;
  const entries = files.map(
    ({ name }) => `${JSON.stringify(name)}: ${load(NodePath.join(root, name))},`,
  );
  const reloadEntries = files.flatMap(({ name, reloads: specifiers }) =>
    specifiers.map((specifier) => {
      const key = reloadKey(NodePath.join(root, name), specifier);
      return `${JSON.stringify(key)}: ${load(`${RELOAD_PREFIX}${key}`)},`;
    }),
  );
  const main = config.worker?.main;
  return [
    `__ffciExports.main = ${main ? load(main) : "null"};`,
    `__ffciExports.setupFiles = [${config.setupFiles.map(load).join(", ")}];`,
    "__ffciExports.files = {",
    ...entries,
    "};",
    "__ffciExports.reloads = {",
    ...reloadEntries,
    "};",
  ].join("\n");
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** Modules that the worker process gives to the bundle when it asks for them. */
function externalModules(missing: ReadonlySet<string>, packages: readonly string[]): Plugin {
  const names = ["vitest", ...NodeModule.builtinModules, ...packages].map(escapeRegExp).join("|");
  const requireModule = (id: string) => ({
    contents: `module.exports = ${BUNDLE_PARAMETERS[0]}(${JSON.stringify(id)});`,
  });
  return {
    name: "external-modules",
    setup(build) {
      const external = (id: string) => ({ path: id, namespace: "ffci-external" });
      build.onResolve({ filter: new RegExp(`^(?:node:.*|cloudflare:.*|${names})$`) }, (args) =>
        external(args.path),
      );
      if (missing.size > 0) {
        const filter = new RegExp(`^(?:${[...missing].map(escapeRegExp).join("|")})$`);
        build.onResolve({ filter }, (args) => external(`${MISSING_PREFIX}${args.path}`));
      }
      build.onLoad({ filter: /.*/, namespace: "ffci-external" }, (args) =>
        requireModule(args.path),
      );
      build.onLoad({ filter: /.*/, namespace: "ffci-raw" }, (args) =>
        requireModule(`${RAW_PREFIX}${args.path}`),
      );
    },
  };
}

const rawImports: Plugin = {
  name: "raw-imports",
  setup(build) {
    build.onResolve({ filter: /\?raw$/ }, (args) => {
      const file = NodePath.resolve(args.resolveDir, args.path.slice(0, -"?raw".length));
      if (!NodeFS.existsSync(file)) return { errors: [{ text: `file not found: ${file}` }] };
      return { path: file, namespace: "ffci-raw" };
    });
  },
};

/** Finds the module of a reload from the place of the test file that asks for it. */
const reloads: Plugin = {
  name: "reloads",
  setup(build) {
    build.onResolve({ filter: new RegExp(`^${RELOAD_PREFIX}`) }, async (args) => {
      const { file, specifier } = parseReloadKey(args.path.slice(RELOAD_PREFIX.length));
      const found = await build.resolve(specifier, {
        kind: args.kind,
        resolveDir: NodePath.dirname(file),
        importer: file,
      });
      if (found.errors.length > 0) return { errors: found.errors };
      return { path: found.path, namespace: found.namespace };
    });
  },
};

/** Marks a resolve that already used an alias, so that it does not use one again. */
const ALIASED = Symbol("aliased");

/** Vite's rule: a text matches the whole import or its first part, and the first match counts. */
function aliases(list: readonly Alias[]): Plugin {
  const matches = ({ find }: Alias, id: string) =>
    typeof find === "string" ? id === find || id.startsWith(`${find}/`) : id.search(find) >= 0;
  return {
    name: "aliases",
    setup(build) {
      for (const { find } of list) {
        const filter =
          typeof find === "string" ? new RegExp(`^${escapeRegExp(find)}(?:/|$)`) : find;
        build.onResolve({ filter }, async (args) => {
          if (args.pluginData === ALIASED) return undefined;
          const alias = list.find((candidate) => matches(candidate, args.path));
          if (!alias) return undefined;
          const target = args.path.replace(alias.find, alias.replacement);
          const {
            path: file,
            namespace,
            errors,
          } = await build.resolve(target, {
            kind: args.kind,
            resolveDir: args.resolveDir,
            importer: args.importer,
            pluginData: ALIASED,
          });
          // As in Vite, an alias to a missing file is an error and never falls back.
          return errors.length > 0 ? { errors } : { path: file, namespace };
        });
      }
    },
  };
}

/** Vite resolves a relative JSX import source from the root, and esbuild from each file. */
const relativeJsxRuntime = (root: string): Plugin => ({
  name: "relative-jsx-runtime",
  setup(build) {
    build.onResolve({ filter: /^\.\/.*\/jsx-(?:dev-)?runtime$/ }, (args) =>
      build
        .resolve(NodePath.resolve(root, args.path), { kind: args.kind, resolveDir: root })
        .then(({ path: file, errors }) => (errors.length > 0 ? undefined : { path: file })),
    );
  },
});

/** Declares in each module the names that stand for its import.meta and its CommonJS values. */
const importMeta = (filter: RegExp, rewritten: ReadonlySet<string>): Plugin => ({
  name: "import-meta",
  setup(build) {
    build.onLoad({ filter }, (args) => {
      const source = NodeFS.readFileSync(args.path, "utf8");
      const isRewritten = rewritten.has(args.path);
      if (!isRewritten && !/import\.meta|__dirname|__filename/.test(source)) return undefined;
      const directory = NodePath.dirname(args.path);
      const names = [
        [IMPORT_META.url, NodeURL.pathToFileURL(args.path).href],
        [IMPORT_META.dirname, directory],
        [IMPORT_META.filename, args.path],
        ["__dirname", directory],
        ["__filename", args.path],
      ] as const;
      // On the first line, so that the line numbers of errors stay right.
      const header = names
        .filter(([name]) => !new RegExp(`\\b(?:var|let|const)\\s+${name}\\b`).test(source))
        .map(([name, value]) => `var ${name} = ${JSON.stringify(value)};`)
        .join(" ");
      // Vite does not change the code of packages, and some have this text in a string.
      const isPackage = args.path.includes("/node_modules/");
      const expanded =
        !isPackage && source.includes("import.meta.glob")
          ? expandGlobImports(source, args.path)
          : source;
      const code = isRewritten
        ? rewriteModuleUse(expanded, args.path, `${BUNDLE_PARAMETERS[1]}.reload`)
        : expanded;
      const loader = TYPESCRIPT_LOADERS[NodePath.extname(args.path)] ?? "js";
      return { contents: `${header} ${code}`, loader };
    });
  },
});
