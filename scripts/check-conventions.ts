#!/usr/bin/env node
/** Checks the rules of AGENTS.md that the type checker does not know. It needs no packages. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const MAX_COMMENT_LINES = 4;
const FOLDERS = ["apps", "packages", "scripts"];
/** A project of its own, which runs in vitest and not in this repository. */
const RECORDINGS = "packages/testkit/workerd/";
/** These have the text of small projects in them, which follow other rules. */
const HOLDS_PROJECTS = /\.test\.ts$|^packages\/testkit\//;

const ALIASES: Readonly<Record<string, string>> = {
  "assert/strict": "Assert",
  "fs/promises": "FSP",
  fs: "FS",
  os: "OS",
  url: "URL",
  vm: "VM",
};

const IMPORT = /^(?:import|export)\s(?:[^"';]*?\sfrom\s)?["']([^"']+)["'];$/gm;
const NAMESPACE = /^import (?:type )?\* as (\w+) from/;

const pascalCase = (text: string) =>
  text.replace(/(?:^|[_-])(\w)/g, (_, letter: string) => letter.toUpperCase());

export function aliasFor(builtin: string): string {
  const name = builtin.slice("node:".length);
  return `Node${ALIASES[name] ?? name.split("/").map(pascalCase).join("")}`;
}

const packageOf = (file: string) =>
  file.startsWith("scripts/") ? "scripts" : file.split("/").slice(0, 2).join("/");

/** The package that an import names, or null for a module of Node and for the same package. */
function importedPackage(file: string, specifier: string): string | null {
  if (specifier.startsWith("#")) return `packages/${specifier.slice(1).split("/")[0]}`;
  if (!specifier.startsWith(".")) return null;
  const target = packageOf(NodePath.posix.join(NodePath.posix.dirname(file), specifier));
  return target === packageOf(file) ? null : target;
}

function checkImports(file: string, source: string, problems: string[]): string[] {
  const packages: string[] = [];
  for (const [statement, specifier = ""] of source.matchAll(IMPORT)) {
    if (specifier.startsWith("node:")) {
      const alias = aliasFor(specifier);
      if (NAMESPACE.exec(statement)?.[1] === alias) continue;
      problems.push(`${file}: import ${specifier} as a namespace with the name ${alias}`);
      continue;
    }
    const target = importedPackage(file, specifier);
    if (target === null) {
      if (specifier.startsWith(".") || HOLDS_PROJECTS.test(file)) continue;
      problems.push(`${file}: ${specifier} is a package, and this repository installs none`);
    } else if (specifier.startsWith(".")) {
      problems.push(`${file}: import ${specifier} by its # name`);
    } else if (target === packageOf(file)) {
      problems.push(`${file}: import ${specifier} by its relative path`);
    } else packages.push(target);
  }
  return packages;
}

function checkText(file: string, source: string, problems: string[]): void {
  let commentLines = 0;
  for (const [index, line] of source.split("\n").entries()) {
    const at = `${file}:${index + 1}`;
    const isComment = /^\s*(?:\/\/|\/?\*+\s+\S)/.test(line);
    commentLines = isComment ? commentLines + 1 : 0;
    if (commentLines === MAX_COMMENT_LINES + 1) {
      problems.push(`${at}: a comment has at most ${MAX_COMMENT_LINES} lines`);
    }
    if (/[\u2013\u2014]/.test(line)) problems.push(`${at}: write a sentence without a dash`);
    if (!isComment && !HOLDS_PROJECTS.test(file) && /(?::|\bas|<|,) any\b/.test(line)) {
      problems.push(`${at}: use unknown and check it, not any`);
    }
  }
}

/** A path that returns to its start, or null. */
function findCycle(graph: ReadonlyMap<string, ReadonlySet<string>>): string[] | null {
  const finished = new Set<string>();
  const visit = (name: string, path: readonly string[]): string[] | null => {
    if (path.includes(name)) return [...path.slice(path.indexOf(name)), name];
    if (finished.has(name)) return null;
    for (const next of graph.get(name) ?? []) {
      const cycle = visit(next, [...path, name]);
      if (cycle) return cycle;
    }
    finished.add(name);
    return null;
  };
  for (const name of graph.keys()) {
    const cycle = visit(name, []);
    if (cycle) return cycle;
  }
  return null;
}

/** The problems of a set of files, given as paths from the root and their text. */
export function checkConventions(files: Readonly<Record<string, string>>): string[] {
  const problems: string[] = [];
  const graph = new Map<string, Set<string>>();
  for (const [file, source] of Object.entries(files)) {
    const imported = checkImports(file, source, problems);
    checkText(file, source, problems);
    // A test may use the testkit, which itself uses the packages.
    if (file.endsWith(".test.ts")) continue;
    const packages = graph.get(packageOf(file)) ?? new Set();
    graph.set(packageOf(file), packages);
    for (const name of imported) packages.add(name);
  }
  const cycle = findCycle(graph);
  if (cycle) problems.push(`packages import each other: ${cycle.join(" -> ")}`);
  return problems;
}

function readSources(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const pattern of FOLDERS.map((folder) => `${folder}/**/*.ts`)) {
    for (const file of NodeFS.globSync(pattern, { cwd: root })) {
      const name = file.replaceAll(NodePath.sep, "/");
      if (name.startsWith(RECORDINGS) || name.includes("node_modules/")) continue;
      files[name] = NodeFS.readFileSync(NodePath.join(root, file), "utf8");
    }
  }
  return files;
}

if (process.argv[1] === NodeURL.fileURLToPath(import.meta.url)) {
  const files = readSources(NodePath.join(import.meta.dirname, ".."));
  const problems = checkConventions(files);
  for (const problem of problems) console.error(problem);
  console.log(`${Object.keys(files).length} files, ${problems.length} problems`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}
