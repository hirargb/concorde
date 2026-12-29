import { hash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { ProjectError } from "../errors.ts";
import { requireFromVitest } from "../projectRequire.ts";
import type { ProjectConfig } from "./config.ts";
import { findReloads, needsVitest } from "./moduleReloads.ts";

export interface TestFile {
  /** Relative to the root of the project. */
  readonly name: string;
  readonly environment: string;
  /** The file replaces modules. That is not possible inside one script. */
  readonly needsVitest: boolean;
  /** The modules that the file imports again after vi.resetModules(). */
  readonly reloads: readonly string[];
  /** Changes when the text of the file changes. */
  readonly hash: string;
}

interface Tinyglobby {
  globSync(
    patterns: readonly string[],
    options: {
      readonly cwd: string;
      readonly ignore: readonly string[];
      readonly dot: boolean;
      readonly expandDirectories: boolean;
    },
  ): string[];
}

const ENVIRONMENT_COMMENT = /@(?:vitest|jest)-environment\s+([\w-]+)/;
const ENVIRONMENT_OPTIONS_COMMENT = /@(?:vitest|jest)-environment-options\s/;

/** Finds the test files with the glob library of vitest, because the patterns differ in others. */
export function findTestFiles(root: string, config: ProjectConfig): TestFile[] {
  const { globSync }: Tinyglobby = requireFromVitest(root)("tinyglobby");
  const { directory, include, exclude } = config;
  const files = globSync(include, {
    cwd: directory,
    ignore: exclude,
    dot: true,
    expandDirectories: false,
  });
  return files
    .map((file) => path.relative(root, path.join(directory, file)))
    .sort()
    .map((name) => {
      const file = path.join(root, name);
      const source = fs.readFileSync(file, "utf8");
      return {
        name,
        environment: environmentOf(file, source, config),
        needsVitest: needsVitest(source),
        reloads: findReloads(source),
        hash: hash("sha1", source),
      };
    });
}

function environmentOf(file: string, source: string, config: ProjectConfig): string {
  if (config.worker) return config.environment;
  if (ENVIRONMENT_OPTIONS_COMMENT.test(source)) {
    throw new ProjectError(`${file}: ffci lacks @vitest-environment-options`);
  }
  return ENVIRONMENT_COMMENT.exec(source)?.[1] ?? config.environment;
}
