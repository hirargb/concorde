import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProjectError } from "#shared/errors";
import { requireFromVitest } from "#shared/projectRequire";

import type { ProjectConfig } from "./config.ts";
import { type ModuleUse, readModuleUse } from "./moduleReloads.ts";

export interface TestFile extends ModuleUse {
  /** Relative to the root of the project. */
  readonly name: string;
  readonly environment: string;
  /** Changes when the text of the file changes. */
  readonly hash: string;
  /** The length of the text. */
  readonly size: number;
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
    .map((file) => NodePath.relative(root, NodePath.join(directory, file)))
    .sort()
    .map((name) => {
      const file = NodePath.join(root, name);
      const source = NodeFS.readFileSync(file, "utf8");
      return {
        name,
        environment: environmentOf(file, source, config),
        ...readModuleUse(source),
        hash: NodeCrypto.hash("sha1", source),
        size: source.length,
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
