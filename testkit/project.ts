import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TestContext } from "node:test";

/** A folder whose node_modules has vitest, vite and esbuild. This project installs no packages. */
const LIBRARIES = process.env["FFCI_LIBS"];

function libraryPath(name: string): string {
  if (!LIBRARIES) throw new Error("FFCI_LIBS is not set");
  return path.join(LIBRARIES, "node_modules", name);
}

export const needsLibraries = {
  skip: LIBRARIES ? false : "set FFCI_LIBS to a project that has vitest installed",
};

const SPEC_IMPORTS = `
import { env, createExecutionContext, waitOnExecutionContext, SELF } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { count } from "../src/index";
`;

const PROJECT_FILES = {
  "package.json": `{ "type": "module" }`,
  "wrangler.jsonc": `{
    // The slashes in the address are not a comment.
    "main": "src/index.ts",
    "vars": { "URL": "https://a.test//x" },
    "d1_databases": [{ "binding": "DB" }],
  }`,
  "vitest.config.mts": `
    import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";
    export default defineWorkersConfig({
      test: {
        testTimeout: 300,
        include: ["test/**/*.spec.ts"],
        poolOptions: { workers: { wrangler: { configPath: "./wrangler.jsonc" } } },
      },
    });
  `,
  "src/index.ts": `
    let calls = 0;
    export const count = () => ++calls;
    export default {
      async fetch(request: Request, env: any) {
        return new Response(env.URL);
      },
    };
  `,
};

export function createTempDirectory(t: TestContext): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ffci-test-")));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** Skips when the packages for a test in a browser environment are not there. */
export const needsReact = {
  skip:
    LIBRARIES && ["jsdom", "react-dom"].every((name) => fs.existsSync(libraryPath(name)))
      ? false
      : "set FFCI_LIBS to a project that has vitest, jsdom and react-dom installed",
};

/** Skips when vitest's own coverage package, which the coverage here uses too, is not there. */
export const needsCoverage = {
  skip:
    LIBRARIES && fs.existsSync(libraryPath("@vitest/coverage-v8"))
      ? false
      : "set FFCI_LIBS to a project that has @vitest/coverage-v8 installed",
};

/** The first line of a spec's own code, after the imports that every spec gets. */
export const FIRST_SPEC_LINE = SPEC_IMPORTS.split("\n").length;

/** Makes a small Worker project. Each spec is the body of test/<name>.spec.ts. */
export function createProject(
  t: TestContext,
  specs: Readonly<Record<string, string>>,
  files: Readonly<Record<string, string>> = {},
): string {
  const root = createTempDirectory(t);
  linkLibraries(root, ["vitest", "vite", "esbuild", "@vitest", "chai"]);
  const specFiles = Object.entries(specs).map(([name, body]): [string, string] => [
    `test/${name}.spec.ts`,
    SPEC_IMPORTS + body,
  ]);
  const all = { ...PROJECT_FILES, ...Object.fromEntries(specFiles), ...files };
  writeFiles(root, all);
  return root;
}

/** Makes a project for plain vitest, without a Worker. */
export function createVitestProject(
  t: TestContext,
  files: Readonly<Record<string, string>>,
  libraries: readonly string[] = [],
): string {
  const root = createTempDirectory(t);
  linkLibraries(root, ["vitest", "vite", "esbuild", "@vitest", "chai", ...libraries]);
  writeFiles(root, { "package.json": `{ "type": "module" }`, ...files });
  return root;
}

/** Copies the project whose answers.json has what the real Workers runtime answered. */
export function createWorkerdProject(t: TestContext): string {
  const root = createTempDirectory(t);
  fs.cpSync(path.join(import.meta.dirname, "workerd"), root, { recursive: true });
  linkLibraries(root, ["vitest", "vite", "esbuild", "@vitest", "chai"]);
  return root;
}

function linkLibraries(root: string, names: readonly string[]): void {
  fs.mkdirSync(path.join(root, "node_modules"));
  for (const name of names) {
    fs.symlinkSync(libraryPath(name), path.join(root, "node_modules", name));
  }
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}
