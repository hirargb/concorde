import * as path from "node:path";

import { requireFromVitest } from "../projectRequire.ts";
import type { Esbuild } from "./esbuild.ts";
import {
  type Alias,
  DEFAULT_INCLUDE,
  defaultExcludeOf,
  readVitestConfig,
  toAliases,
} from "./vitestConfig.ts";
import { readWorkerConfig, type WorkerConfig } from "./workerConfig.ts";

/** What happens to mocks before each test. */
export interface MockOptions {
  readonly clearMocks: boolean;
  readonly mockReset: boolean;
  readonly restoreMocks: boolean;
  readonly unstubEnvs: boolean;
  readonly unstubGlobals: boolean;
}

export interface ProjectConfig {
  readonly directory: string;
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  readonly testTimeout: number;
  readonly hookTimeout: number;
  readonly globals: boolean;
  readonly environment: string;
  readonly environmentOptions: Readonly<Record<string, unknown>>;
  readonly setupFiles: readonly string[];
  readonly aliases: readonly Alias[];
  readonly conditions: readonly string[];
  readonly jsxImportSource: string | null;
  readonly env: Readonly<Record<string, string>>;
  readonly mocks: MockOptions;
  /** Null for a project that runs in Node and not in a Worker. */
  readonly worker: WorkerConfig | null;
}

export async function loadConfig(
  projectRoot: string,
  esbuild: Esbuild,
  configFile?: string,
): Promise<ProjectConfig> {
  const { version } = requireFromVitest(projectRoot)("vitest/package.json");
  const defaultExclude = defaultExcludeOf(version);
  const config = await readVitestConfig(projectRoot, esbuild, defaultExclude, configFile);
  const { test = {}, resolve = {} } = config;
  const root = path.resolve(projectRoot, config.root ?? ".");
  const pool = test.poolOptions?.workers;
  return {
    directory: path.resolve(root, test.dir ?? "."),
    include: test.include ?? DEFAULT_INCLUDE,
    exclude: test.exclude ?? defaultExclude,
    testTimeout: test.testTimeout ?? 5_000,
    hookTimeout: test.hookTimeout ?? 10_000,
    globals: test.globals ?? false,
    environment: test.environment ?? "node",
    environmentOptions: test.environmentOptions ?? {},
    setupFiles: [test.setupFiles ?? []].flat().map((file) => path.resolve(root, file)),
    aliases: toAliases(test.alias, resolve.alias),
    conditions: resolve.conditions ?? [],
    jsxImportSource: config.oxc?.jsx?.importSource ?? config.esbuild?.jsxImportSource ?? null,
    env: test.env ?? {},
    mocks: {
      clearMocks: test.clearMocks ?? false,
      mockReset: test.mockReset ?? false,
      restoreMocks: test.restoreMocks ?? false,
      unstubEnvs: test.unstubEnvs ?? false,
      unstubGlobals: test.unstubGlobals ?? false,
    },
    worker: pool ? readWorkerConfig(root, pool) : null,
  };
}
