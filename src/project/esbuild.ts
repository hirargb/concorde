import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

interface ResolveResult {
  readonly path?: string;
  readonly namespace?: string;
  readonly external?: boolean;
  readonly errors?: readonly { readonly text: string }[];
}

interface LoadResult {
  readonly contents: string;
  readonly loader?: string;
}

interface PluginBuild {
  onResolve(
    options: { readonly filter: RegExp },
    resolve: (args: { readonly path: string; readonly resolveDir: string }) => ResolveResult,
  ): void;
  onLoad(
    options: { readonly filter: RegExp; readonly namespace?: string },
    load: (args: { readonly path: string }) => LoadResult | undefined,
  ): void;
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
  const owner = fs.existsSync(vite) ? vite : path.join(root, "package.json");
  return createRequire(owner)("esbuild");
}
