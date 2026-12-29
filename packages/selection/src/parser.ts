import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { requireFromVitest } from "#shared/projectRequire";

export interface SyntaxNode {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly [key: string]: unknown;
}

export type Parse = (code: string) => SyntaxNode;

/** The parser of the project's own vite: from rollup, or from rolldown since vite 8. */
export async function loadParser(root: string): Promise<Parse> {
  for (const require of [
    requireFromVitest(root),
    NodeModule.createRequire(NodePath.join(root, "package.json")),
  ]) {
    for (const name of ["rollup/parseAst", "rolldown/parseAst"]) {
      try {
        const vite = NodeModule.createRequire(require.resolve("vite/package.json"));
        const { parseAst } = await import(NodeURL.pathToFileURL(vite.resolve(name)).href);
        return (code) => parseAst(code);
      } catch {
        // This vite has the other parser.
      }
    }
  }
  throw new Error("the project's vite has no parser");
}
