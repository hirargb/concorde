import * as fs from "node:fs";
import * as path from "node:path";

import type { ProjectConfig } from "./config.ts";
import type { Esbuild, Plugin } from "./esbuild.ts";
import { expandGlobImports } from "./globImports.ts";

export const BUNDLE_NAME = "ffci.js";
/** The bundle asks for a raw text file with this prefix, so no process parses megabytes of strings. */
export const RAW_PREFIX = "raw:";

export interface Bundle {
  readonly code: string;
  readonly sourceMap: string | null;
}

export const findTestFiles = (root: string, include: readonly string[]) =>
  include.flatMap((pattern) => fs.globSync(pattern, { cwd: root })).sort();

/**
 * Compiles the app and every test file once, into one script. Each call of the script gives new
 * module instances, so every test file starts with clean module state without a second compile.
 */
export async function bundle(
  root: string,
  config: ProjectConfig,
  esbuild: Esbuild,
  files: readonly string[],
  options: { readonly sourceMap?: boolean } = {},
): Promise<Bundle> {
  const { outputFiles } = await esbuild.build({
    stdin: { contents: entrySource(root, config.main, files), resolveDir: root, loader: "js" },
    outfile: BUNDLE_NAME,
    bundle: true,
    write: false,
    format: "cjs",
    platform: "browser",
    target: "esnext",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["module", "main"],
    external: ["vitest", "cloudflare:*", "node:*"],
    loader: { ".sql": "text", ".txt": "text", ".html": "text" },
    define: { "process.env.NODE_ENV": '"test"' },
    // Turns import() into a call that uses the modules inside the bundle.
    supported: { "dynamic-import": false },
    sourcemap: options.sourceMap ? "external" : false,
    sourcesContent: false,
    logLevel: "silent",
    plugins: [viteImports],
  });
  const output = (extension: string) =>
    outputFiles.find((file) => file.path.endsWith(extension))?.text ?? null;
  return { code: output(".js") ?? "", sourceMap: output(".map") };
}

function entrySource(root: string, main: string, files: readonly string[]): string {
  const load = (file: string) => `() => import(${JSON.stringify(file)})`;
  const entries = files.map((file) => `${JSON.stringify(file)}: ${load(path.join(root, file))},`);
  return [`export const main = ${load(main)};`, "export const files = {", ...entries, "};"].join(
    "\n",
  );
}

const viteImports: Plugin = {
  name: "vite-imports",
  setup(build) {
    build.onResolve({ filter: /\?raw$/ }, (args) => {
      const file = path.resolve(args.resolveDir, args.path.slice(0, -"?raw".length));
      if (!fs.existsSync(file)) return { errors: [{ text: `file not found: ${file}` }] };
      return { path: `${RAW_PREFIX}${file}`, external: true };
    });
    build.onLoad({ filter: /\.(?:spec|test)\.[mc]?tsx?$/ }, (args) => {
      const source = fs.readFileSync(args.path, "utf8");
      if (!source.includes("import.meta.glob")) return undefined;
      return { contents: expandGlobImports(source, args.path), loader: "ts" };
    });
  },
};
