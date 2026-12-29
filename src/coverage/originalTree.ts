import type { SyntaxNode } from "../selection/parser.ts";

/** The names that this tool and esbuild declare for import.meta, and for the exports of a module. */
const ADDED_NAMES = /^(?:__ffci[A-Z]\w*|__dirname|__filename|import_meta)\d*$/;

/** The functions that esbuild adds to a bundle. */
const WRAPPERS = new Set(["__esm", "__commonJS"]);
const HELPERS = new Set(["__export", "__reExport", "__toESM", "__toCommonJS", "__require"]);

const isNode = (value: unknown): value is SyntaxNode =>
  typeof value === "object" && value !== null && typeof Object(value).type === "string";

const childOf = (node: SyntaxNode, key: string) => {
  const child = node[key];
  return isNode(child) ? child : null;
};

const listOf = (node: SyntaxNode, key: string): readonly SyntaxNode[] => {
  const list = node[key];
  return Array.isArray(list) ? list.filter(isNode) : [];
};

/** The name of the function that an expression calls, also behind await. */
function calledName(node: SyntaxNode | null): string {
  if (node?.type === "AwaitExpression") return calledName(childOf(node, "argument"));
  if (node?.type !== "CallExpression") return "";
  const callee = childOf(node, "callee");
  return callee?.type === "Identifier" ? String(callee["name"]) : "";
}

/** The names of all wrapper functions, by which one module starts another. */
export const findWrappers = (code: string): ReadonlySet<string> =>
  new Set([...code.matchAll(/^var (\S+) = __(?:esm|commonJS)\(/gm)].map(([, name = ""]) => name));

/**
 * Takes back what esbuild changed to put many modules into one script, so that the tree has the
 * statements of the source files: no wrapper functions, and declarations in place of assignments.
 */
export function restoreModules(program: SyntaxNode, wrappers: ReadonlySet<string>): SyntaxNode {
  const statements = listOf(program, "body");
  const hoisted = new Set<string>();
  for (const { declarator } of declarators(statements)) {
    const name = String(childOf(declarator, "id")?.["name"]);
    if (!childOf(declarator, "init")) hoisted.add(name);
  }
  const exportObjects = new Set(
    statements
      .map((statement) => childOf(statement, "expression"))
      .filter((expression) => calledName(expression) === "__export")
      .map((call) => String(call && listOf(call, "arguments")[0]?.["name"])),
  );
  const isGenerated = (statement: SyntaxNode) => {
    const expression = childOf(statement, "expression");
    // `import_a = __toESM(require_a())` was an import.
    const target = expression && childOf(expression, "left");
    if (ADDED_NAMES.test(String(target?.["name"]))) return true;
    const assigned = expression?.type === "AssignmentExpression" ? "right" : null;
    const name = calledName(expression && assigned ? childOf(expression, assigned) : expression);
    if (HELPERS.has(name) || wrappers.has(name)) return true;
    return statement["directive"] === "use strict";
  };
  const restore = (statement: SyntaxNode): readonly SyntaxNode[] => {
    if (isGenerated(statement)) return [];
    if (statement.type === "VariableDeclaration") {
      const own = listOf(statement, "declarations").flatMap((declarator) => {
        const init = childOf(declarator, "init");
        const name = calledName(init);
        const declared = String(childOf(declarator, "id")?.["name"]);
        if (WRAPPERS.has(name) || ADDED_NAMES.test(declared) || exportObjects.has(declared)) {
          return [];
        }
        return HELPERS.has(name) || wrappers.has(name) ? [] : [declarator];
      });
      const modules = listOf(statement, "declarations").flatMap(moduleStatements);
      const rest = own.length > 0 ? [{ ...statement, declarations: own }] : [];
      return [...rest, ...modules.flatMap(restore)];
    }
    return [toDeclaration(statement, hoisted)];
  };
  return withoutNameCalls({ ...program, body: statements.flatMap(restore) });
}

function* declarators(statements: readonly SyntaxNode[]) {
  for (const statement of statements) {
    if (statement.type !== "VariableDeclaration") continue;
    for (const declarator of listOf(statement, "declarations")) yield { declarator };
  }
}

/** The statements in `__esm({ "src/a.ts"() { ... } })`. */
function moduleStatements(declarator: SyntaxNode): readonly SyntaxNode[] {
  const init = childOf(declarator, "init");
  if (!init || !WRAPPERS.has(calledName(init))) return [];
  const [modules] = listOf(init, "arguments");
  const [property] = modules ? listOf(modules, "properties") : [];
  const body = property && childOf(property, "value");
  const block = body && childOf(body, "body");
  return block ? listOf(block, "body") : [];
}

/** `a = 1` was `const a = 1`, when esbuild declares the name outside of the module. */
function toDeclaration(statement: SyntaxNode, hoisted: ReadonlySet<string>): SyntaxNode {
  const expression = childOf(statement, "expression");
  if (statement.type !== "ExpressionStatement" || expression?.type !== "AssignmentExpression") {
    return statement;
  }
  const id = childOf(expression, "left");
  const init = childOf(expression, "right");
  if (id?.type !== "Identifier" || !init || !hoisted.has(String(id["name"]))) return statement;
  if (init.type === "ClassExpression") return { ...init, type: "ClassDeclaration" };
  const { start, end } = expression;
  const declarator = { type: "VariableDeclarator", start, end, id, init };
  return {
    type: "VariableDeclaration",
    start: statement.start,
    end: statement.end,
    kind: "const",
    declarations: [declarator],
  };
}

/** `__name(fn, "fn")` keeps the name of a function, and was only `fn`. */
function withoutNameCalls(node: SyntaxNode): SyntaxNode {
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.filter((item) => !isNameStatement(item)).map(visit);
    if (!isNode(value)) return value;
    if (calledName(value) === "__name" && value.type === "CallExpression") {
      return visit(listOf(value, "arguments")[0]);
    }
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, visit(child)]));
  };
  return visit(node) as SyntaxNode;
}

const isNameStatement = (value: unknown) =>
  isNode(value) &&
  value.type === "ExpressionStatement" &&
  calledName(childOf(value, "expression")) === "__name";
