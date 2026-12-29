import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProjectError } from "#shared/errors";

interface StepOptions {
  readonly name: string;
  /**
   * Patterns for the files that the result depends on. When the step passed before on the same
   * files, it does not run again.
   */
  readonly paths?: readonly string[];
}

interface TestStep extends StepOptions {
  readonly tests: true;
}

interface CommandStep extends StepOptions {
  readonly run: string;
}

export type Step = TestStep | CommandStep;

/** A step that runs before the others, and only when one of the files in `when` changed. */
export interface SetupStep extends CommandStep {
  readonly when: readonly string[];
}

/** A test that needs the real runtime. It is reported as deferred, never as passed. */
export interface DeferredTest {
  readonly file: string;
  readonly test: string;
  readonly reason: string;
}

export interface Settings {
  readonly before: readonly SetupStep[];
  readonly steps: readonly Step[];
  readonly workerdOnly: readonly DeferredTest[];
}

type Fields = Readonly<Record<string, unknown>>;

export const settingsFile = (root: string) => NodePath.join(root, "ffci.json");
export const cacheDirectory = (root: string) => NodePath.join(root, "node_modules/.cache/ffci");

export function readSettings(root: string): Settings {
  const file = settingsFile(root);
  const settings: Fields = NodeFS.existsSync(file)
    ? JSON.parse(NodeFS.readFileSync(file, "utf8"))
    : {};
  const list = (key: keyof Settings): readonly Fields[] => {
    const value = settings[key] ?? [];
    if (!Array.isArray(value)) throw new ProjectError(`${file}: ${key} must be a list`);
    return value;
  };
  const text = (fields: Fields, key: string): string => {
    const value = fields[key];
    if (typeof value === "string" && value !== "") return value;
    throw new ProjectError(`${file}: "${key}" is missing in ${JSON.stringify(fields)}`);
  };

  return {
    before: list("before").map((step) => {
      const { when } = step;
      if (!Array.isArray(when)) throw new ProjectError(`${file}: "when" must be a list of files`);
      return { name: text(step, "name"), run: text(step, "run"), when: when.map(String) };
    }),
    steps: list("steps").map((step) => {
      const { paths } = step;
      if (paths !== undefined && !(Array.isArray(paths) && paths.length > 0)) {
        throw new ProjectError(`${file}: "paths" must be a list of patterns`);
      }
      const options = { name: text(step, "name"), ...(paths && { paths: paths.map(String) }) };
      return step["tests"] === true
        ? { ...options, tests: true }
        : { ...options, run: text(step, "run") };
    }),
    workerdOnly: list("workerdOnly").map((entry) => ({
      file: text(entry, "file"),
      test: text(entry, "test"),
      reason: text(entry, "reason"),
    })),
  };
}
