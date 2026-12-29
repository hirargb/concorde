import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { ProjectError } from "#shared/errors";
import { requireFromVitest } from "#shared/projectRequire";

export interface BuildMessage {
  readonly text: string;
}

interface ResolveResult {
  readonly path?: string;
  readonly namespace?: string;
  readonly errors?: readonly BuildMessage[];
}

interface ResolveArguments {
  readonly path: string;
  readonly importer: string;
  readonly kind: string;
  readonly resolveDir: string;
  readonly pluginData?: unknown;
}

interface LoadResult {
  readonly contents: string;
  readonly loader?: string;
}

interface PluginBuild {
  onResolve(
    options: { readonly filter: RegExp },
    resolve: (
      args: ResolveArguments,
    ) => ResolveResult | undefined | Promise<ResolveResult | undefined>,
  ): void;
  onLoad(
    options: { readonly filter: RegExp; readonly namespace?: string },
    load: (args: { readonly path: string }) => LoadResult | undefined,
  ): void;
  resolve(
    path: string,
    options: {
      readonly kind: string;
      readonly resolveDir: string;
      readonly importer?: string;
      readonly pluginData?: unknown;
    },
  ): Promise<{
    readonly path: string;
    readonly namespace: string;
    readonly errors: readonly BuildMessage[];
  }>;
}

export interface Plugin {
  readonly name: string;
  setup(build: PluginBuild): void;
}

/** The part of esbuild that this project calls. It has no packages, so it cannot import the types. */
export interface Esbuild {
  build(options: {
    readonly plugins: readonly Plugin[];
    readonly write: false;
    readonly [option: string]: unknown;
  }): Promise<{
    readonly outputFiles: readonly { readonly path: string; readonly text: string }[];
    readonly metafile: { readonly inputs: Readonly<Record<string, unknown>> };
  }>;
  transform(
    source: string,
    options: Readonly<Record<string, unknown>>,
  ): Promise<{ readonly code: string; readonly map: string }>;
}

/**
 * The esbuild that the tested project already has, usually through vite. Vite 8 has none, so the
 * environment variable FFCI_ESBUILD can give the folder of one.
 */
export function loadEsbuild(root: string): Esbuild {
  const viteOf = (require: NodeJS.Require) =>
    NodeModule.createRequire(require.resolve("vite/package.json"));
  const project = NodeModule.createRequire(NodePath.join(root, "package.json"));
  const given = process.env["FFCI_ESBUILD"];
  const places = [
    () => viteOf(project)("esbuild"),
    () => viteOf(requireFromVitest(root))("esbuild"),
    () => project("esbuild"),
    () => given && project(NodePath.resolve(given)),
  ];
  for (const load of places) {
    try {
      const esbuild = load();
      if (esbuild) return esbuild;
    } catch (error) {
      if (Object(error).code !== "MODULE_NOT_FOUND") throw error;
    }
  }
  throw new ProjectError("this project has no esbuild: set FFCI_ESBUILD to the folder of one");
}

const UNRESOLVED = /^Could not resolve "(.*)"$/;

/** The imports that no file exists for. Empty when the build failed for any other reason too. */
export function unresolvedImports(error: unknown): ReadonlySet<string> {
  const errors: readonly BuildMessage[] = Object(error).errors ?? [];
  const names = errors.map(({ text }) => UNRESOLVED.exec(text)?.[1]);
  return new Set(names.every((name) => name !== undefined) ? names : []);
}
