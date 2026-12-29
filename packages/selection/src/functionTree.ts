import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Parse, SyntaxNode } from "./parser.ts";

/**
 * One function of the bundle. Its hash covers its body without the bodies of the functions inside
 * it, so a change inside an inner function changes only the hash of that one. The names and the
 * parameters of the inner functions belong to the outer one.
 */
export interface FunctionNode {
  /** Offsets in the text of the segment. */
  readonly start: number;
  readonly end: number;
  readonly hash: string;
  readonly children: readonly FunctionNode[];
}

/** The part of the bundle that comes from one source file. */
export interface Segment {
  readonly name: string;
  readonly start: number;
  readonly end: number;
  readonly tree: FunctionNode;
}

interface Piece {
  readonly name: string;
  readonly start: number;
  readonly text: string;
  /** Null for the code of a package. */
  readonly program: SyntaxNode | null;
}

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
/** esbuild writes the name of the source file above the code of each module. */
const SEGMENT_START = /^\/\/ (\S.*)$/gm;
const RUNTIME = "(runtime)";
/** The list of the test files. A new test file changes it, and no other test depends on that. */
const ENTRY = "<stdin>";

const shortHash = (text: string) => NodeCrypto.hash("sha1", text).slice(0, 16);

/**
 * Reads the code of a bundle, without that of installed packages, because the lockfile stands for
 * it. Throws when the code cannot be read, and then every test runs.
 */
export function readSegments(
  root: string,
  code: string,
  modules: readonly string[],
  parse: Parse,
): Segment[] {
  const pieces = splitIntoPieces(code, modules, parse);
  const names = new NameTable(root, pieces);
  return pieces.flatMap(({ name, start, text, program }) => {
    if (!program || name === ENTRY) return [];
    const whole = { start: 0, end: text.length };
    const rename = names.renamerOf(name);
    return {
      name,
      start,
      end: start + text.length,
      tree: toFunctionNode(text, whole, program, whole, rename),
    };
  });
}

const isInstalled = (name: string) => name.includes("node_modules/") || name === RUNTIME;

interface ModuleRange {
  readonly name: string;
  readonly start: number;
  readonly end: number;
}

/** Where the code of each module is in the bundle. */
export function findModules(code: string, modules: readonly string[]): ModuleRange[] {
  const known = new Set(modules);
  // A line inside a text can look like the start of a module, but it rarely has the name of one.
  const marks = [
    { index: 0, name: RUNTIME },
    ...[...code.matchAll(SEGMENT_START)]
      .map(({ index, 1: name = "" }) => ({ index, name }))
      .filter(({ name }) => known.has(name)),
  ];
  if (new Set(marks.map(({ name }) => name)).size !== marks.length) {
    throw new Error("the bundle has two modules with one name");
  }
  return marks.map(({ index: start, name }, at) => {
    return { name, start, end: marks[at + 1]?.index ?? code.length };
  });
}

function splitIntoPieces(code: string, modules: readonly string[], parse: Parse): Piece[] {
  return findModules(code, modules).map(({ name, start, end }) => {
    const text = code.slice(start, end);
    return { name, start, text, program: isInstalled(name) ? null : parse(text) };
  });
}

type Rename = (name: string) => string;

const WORD = /[\p{ID_Start}$_][\p{ID_Continue}$]*/gu;

/**
 * esbuild adds a number to a name that is used twice in the bundle, so one new name can change the
 * numbers in all other files. This table gives a name that stays the same: for a name of a module,
 * the module and the name there, and for a name inside a function, the name in the source file.
 */
class NameTable {
  readonly #moduleNames = new Map<string, string>();
  readonly #words = new Map<string, ReadonlySet<string>>();

  constructor(root: string, pieces: readonly Piece[]) {
    for (const { name: piece, text, program } of pieces) {
      const words = readWords(root, piece);
      this.#words.set(piece, words);
      const declared = program ? declaredNames(program) : namesInText(text);
      declared.forEach((name, index) => {
        const original = originalName(name, words) ?? (words.size > 0 ? `~${index}` : name);
        this.#moduleNames.set(name, `<${piece}|${original}>`);
      });
    }
  }

  /** esbuild never gives a name inside a function the name of a module's own variable. */
  renamerOf(piece: string): Rename {
    const words = this.#words.get(piece) ?? new Set();
    return (name) => this.#moduleNames.get(name) ?? originalName(name, words) ?? name;
  }
}

/** All names in the source file of a module. Without a file, its names stay as they are. */
function readWords(root: string, piece: string): ReadonlySet<string> {
  if (isInstalled(piece)) return new Set();
  try {
    return new Set(NodeFS.readFileSync(NodePath.resolve(root, piece), "utf8").match(WORD));
  } catch {
    return new Set();
  }
}

/** The name before esbuild added a number. Null when that is not certain. */
function originalName(name: string, words: ReadonlySet<string>): string | null {
  if (words.has(name)) return name;
  const candidates: string[] = [];
  for (let end = name.length - 1; end > 0 && /\d/.test(name.charAt(end)); end--) {
    if (words.has(name.slice(0, end))) candidates.push(name.slice(0, end));
  }
  const [only, ...others] = candidates;
  return only !== undefined && others.length === 0 ? only : null;
}

/** The same for a package, without a parser: esbuild starts such a line at the first column. */
const namesInText = (text: string): string[] =>
  [...text.matchAll(/^(?:var|let|const|class|(?:async )?function\*?) ([^={(;]+)/gm)].flatMap(
    ([, names = ""]) => names.match(WORD) ?? [],
  );

/** The names that the code of one module declares at the top of the bundle. */
function declaredNames(program: SyntaxNode): string[] {
  const names: string[] = [];
  const addPattern = (node: unknown): void => {
    if (!isSyntaxNode(node)) return;
    if (node.type === "Identifier") names.push(String(node["name"]));
    else for (const part of partsOf(node)) if (part !== node["right"]) addPattern(part);
  };
  for (const statement of partsOf(program)) {
    if (statement.type === "VariableDeclaration") {
      for (const declarator of partsOf(statement)) addPattern(declarator["id"]);
    } else if (/^(?:Function|Class)Declaration$/.test(statement.type)) addPattern(statement["id"]);
  }
  return names;
}

interface Range {
  readonly start: number;
  readonly end: number;
}

/** Hashes the text of `own`, with stable names and without the bodies of the functions in it. */
function toFunctionNode(
  text: string,
  { start, end }: Range,
  body: SyntaxNode,
  own: Range,
  rename: Rename,
): FunctionNode {
  const changes: (Range & { readonly replacement: string })[] = [];
  const children: FunctionNode[] = [];

  const visit = (node: SyntaxNode, outer: SyntaxNode | null, isHeader: boolean): void => {
    if (isStrictDirective(node)) {
      const indent = /\s*$/.exec(text.slice(own.start, node.start))?.[0].length ?? 0;
      changes.push({ start: node.start - indent, end: node.end, replacement: "" });
      return;
    }
    if (node.type === "Identifier") {
      const name = String(node["name"]);
      const replacement = rename(name);
      if (replacement !== name && !isPropertyName(node, outer)) {
        changes.push({ start: node.start, end: node.end, replacement });
      }
      return;
    }
    const inner = node["body"];
    if (!isHeader && FUNCTIONS.has(node.type) && !isConstructor(outer) && isSyntaxNode(inner)) {
      // The range of a method starts at its name, as in V8.
      const range = isMethod(outer) ? outer : node;
      children.push(toFunctionNode(text, range, inner, inner, rename));
      changes.push({ start: inner.start, end: inner.end, replacement: "\0" });
      for (const part of partsOf(node)) if (part !== inner) visit(part, node, true);
      return;
    }
    for (const part of partsOf(node)) visit(part, node, isHeader);
  };
  visit(body, null, false);

  const parts: string[] = [];
  let at = own.start;
  for (const change of changes.sort((a, b) => a.start - b.start)) {
    // A short property has its name twice at the same place.
    if (change.start < at) continue;
    parts.push(text.slice(at, change.start), change.replacement);
    at = change.end;
  }
  parts.push(text.slice(at, own.end));
  return {
    start,
    end,
    hash: shortHash(parts.join("")),
    children: children.sort((a, b) => a.start - b.start),
  };
}

/**
 * esbuild writes this or not, as it finds the import of a module first by its path or by an alias.
 * The script of the bundle is strict in any case.
 */
const isStrictDirective = (node: SyntaxNode) =>
  node.type === "ExpressionStatement" && node["directive"] === "use strict";

const isSyntaxNode = (value: unknown): value is SyntaxNode =>
  typeof value === "object" && value !== null && typeof Reflect.get(value, "type") === "string";

const partsOf = (node: SyntaxNode): SyntaxNode[] =>
  Object.values(node).flatMap((value) =>
    Array.isArray(value) ? value.filter(isSyntaxNode) : isSyntaxNode(value) ? [value] : [],
  );

/** A name after a dot or before a colon is a text, and esbuild never changes it. */
function isPropertyName(node: SyntaxNode, outer: SyntaxNode | null): boolean {
  if (!outer || outer["computed"] === true) return false;
  if (outer.type === "MemberExpression") return outer["property"] === node;
  return outer["key"] === node && outer["shorthand"] !== true;
}

const isMethod = (node: SyntaxNode | null): node is SyntaxNode =>
  node?.type === "MethodDefinition" ||
  (node?.type === "Property" && (node["method"] === true || node["kind"] !== "init"));

/** V8 reports a constructor with the range of its class, so it belongs to the code around it. */
const isConstructor = (node: SyntaxNode | null) =>
  node?.type === "MethodDefinition" && node["kind"] === "constructor";
