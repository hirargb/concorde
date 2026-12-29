import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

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
  }>;
}

/** The esbuild that the tested project already has, usually through vite. */
export function loadEsbuild(root: string): Esbuild {
  const vite = path.join(root, "node_modules/vite/package.json");
  const owner = fs.existsSync(vite) ? fs.realpathSync(vite) : path.join(root, "package.json");
  return createRequire(owner)("esbuild");
}

const UNRESOLVED = /^Could not resolve "(.*)"$/;

/** The imports that no file exists for. Empty when the build failed for any other reason too. */
export function unresolvedImports(error: unknown): ReadonlySet<string> {
  const errors: readonly BuildMessage[] = Object(error).errors ?? [];
  const names = errors.map(({ text }) => UNRESOLVED.exec(text)?.[1]);
  return new Set(names.every((name) => name !== undefined) ? names : []);
}
