import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { ProjectError } from "#shared/errors";

export interface RepositorySettings {
  /** The owner and the name, such as `octo/website`. */
  readonly repository: string;
  /** How many machines wait for a job of this repository at all times. */
  readonly machines: number;
}

export interface RunnerSettings {
  readonly repositories: readonly RepositorySettings[];
  readonly labels: readonly string[];
  readonly sandboxUrl: string;
  readonly githubUrl: string;
  /** The records and the logs. */
  readonly directory: string;
}

const REPOSITORY = /^[\w.-]+\/[\w.-]+$/;
const KNOWN = new Set(["repositories", "labels", "sandboxUrl", "githubUrl", "directory"]);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function readRunnerSettings(file: string): RunnerSettings {
  const fail = (problem: string) => new ProjectError(`${file}: ${problem}`);
  let given: unknown;
  try {
    given = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  } catch (error) {
    throw fail(error instanceof Error ? error.message : String(error));
  }
  if (!isRecord(given)) throw fail("the settings must be an object");
  const unknown = Object.keys(given).filter((name) => !KNOWN.has(name));
  if (unknown.length > 0) throw fail(`unknown settings: ${unknown.join(", ")}`);

  const text = (name: string, fallback: string): string => {
    const value = given[name] ?? fallback;
    if (typeof value === "string" && value !== "") return value;
    throw fail(`"${name}" must be a text`);
  };
  const { repositories, labels = ["concorde"] } = given;
  if (!Array.isArray(repositories) || repositories.length === 0) {
    throw fail(`"repositories" must be a list with at least one entry`);
  }
  if (
    !Array.isArray(labels) ||
    labels.length === 0 ||
    !labels.every((l) => typeof l === "string")
  ) {
    throw fail(`"labels" must be a list of texts`);
  }
  return {
    repositories: repositories.map((entry: unknown) => {
      const { repository, machines = 1 } = isRecord(entry) ? entry : {};
      if (typeof repository !== "string" || !REPOSITORY.test(repository)) {
        throw fail(`"repository" must be an owner and a name, such as octo/website`);
      }
      if (typeof machines !== "number" || !Number.isInteger(machines) || machines < 1) {
        throw fail(`"machines" of ${repository} must be a whole number above 0`);
      }
      return { repository, machines };
    }),
    labels,
    sandboxUrl: text("sandboxUrl", "http://127.0.0.1:7070").replace(/\/+$/, ""),
    githubUrl: text("githubUrl", "https://api.github.com").replace(/\/+$/, ""),
    directory: NodePath.resolve(NodePath.dirname(file), text("directory", "concorde-runners")),
  };
}
