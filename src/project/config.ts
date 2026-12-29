import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import * as vm from "node:vm";

import { ProjectError } from "../errors.ts";
import type { Esbuild, Plugin } from "./esbuild.ts";
import { parseJsonc } from "./jsonc.ts";

export interface ProjectConfig {
  readonly include: readonly string[];
  readonly testTimeout: number;
  readonly hookTimeout: number;
  readonly isolatedStorage: boolean;
  /** The absolute path of the Worker's entry file. */
  readonly main: string;
  readonly vars: Readonly<Record<string, unknown>>;
  readonly d1Bindings: readonly string[];
  readonly r2Bindings: readonly string[];
}

interface VitestConfig {
  readonly test?: {
    readonly include?: readonly string[];
    readonly testTimeout?: number;
    readonly hookTimeout?: number;
    readonly poolOptions?: {
      readonly workers?: {
        readonly isolatedStorage?: boolean;
        readonly wrangler?: { readonly configPath?: string };
        readonly miniflare?: { readonly bindings?: Record<string, unknown> };
      };
    };
  };
}

interface WranglerConfig {
  readonly main?: string;
  readonly vars?: Record<string, unknown>;
  readonly d1_databases?: readonly { readonly binding: string }[];
  readonly r2_buckets?: readonly { readonly binding: string }[];
  readonly [key: string]: unknown;
}

const VITEST_CONFIG_FILES = ["vitest.config.mts", "vitest.config.ts"];
const UNSUPPORTED_BINDINGS = [
  "durable_objects",
  "kv_namespaces",
  "queues",
  "workflows",
  "hyperdrive",
  "services",
];

export async function loadConfig(root: string, esbuild: Esbuild): Promise<ProjectConfig> {
  const { test = {} } = await readVitestConfig(root, esbuild);
  if (!test.include) throw new ProjectError("the vitest config has no test.include");
  const pool = test.poolOptions?.workers ?? {};
  const wranglerFile = path.resolve(root, pool.wrangler?.configPath ?? "wrangler.jsonc");
  const wrangler = parseJsonc(fs.readFileSync(wranglerFile, "utf8")) as WranglerConfig;
  if (!wrangler.main) throw new ProjectError(`${wranglerFile} has no main`);

  const unsupported = UNSUPPORTED_BINDINGS.filter((key) => !isEmpty(wrangler[key]));
  if (unsupported.length > 0) {
    throw new ProjectError(`ffci cannot simulate these bindings: ${unsupported.join(", ")}`);
  }
  return {
    include: test.include,
    testTimeout: test.testTimeout ?? 5_000,
    hookTimeout: test.hookTimeout ?? 10_000,
    isolatedStorage: pool.isolatedStorage !== false,
    main: path.resolve(root, wrangler.main),
    vars: { ...wrangler.vars, ...pool.miniflare?.bindings },
    d1Bindings: (wrangler.d1_databases ?? []).map(({ binding }) => binding),
    r2Bindings: (wrangler.r2_buckets ?? []).map(({ binding }) => binding),
  };
}

const isEmpty = (value: unknown) =>
  value === undefined || value === null || Object.keys(value).length === 0;

/** Gives back the plain settings, without the Workers pool that the real functions start. */
const plainDefineConfig: Plugin = {
  name: "plain-define-config",
  setup(build) {
    build.onResolve({ filter: /^(?:@cloudflare\/vitest-pool-workers|vitest)\/config$/ }, () => ({
      path: "define-config",
      namespace: "ffci",
    }));
    build.onLoad({ filter: /.*/, namespace: "ffci" }, () => ({
      contents: `
        export const defineConfig = (config) => config;
        export const defineWorkersConfig = defineConfig;
      `,
    }));
  },
};

async function readVitestConfig(root: string, esbuild: Esbuild): Promise<VitestConfig> {
  const file = VITEST_CONFIG_FILES.map((name) => path.join(root, name)).find(fs.existsSync);
  if (!file) throw new ProjectError(`no vitest config in ${root}`);
  const { outputFiles } = await esbuild.build({
    entryPoints: [file],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    logLevel: "silent",
    plugins: [plainDefineConfig],
  });
  const module: { exports: { default?: VitestConfig } } = { exports: {} };
  const evaluate = vm.compileFunction(outputFiles[0]?.text ?? "", ["module", "exports", "require"]);
  evaluate(module, module.exports, createRequire(file));
  if (!module.exports.default) throw new ProjectError(`${file} has no default export`);
  return module.exports.default;
}
