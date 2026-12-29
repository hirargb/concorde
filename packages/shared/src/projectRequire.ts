import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

/** Loads packages as the vitest of the tested project would, so both use the same copies. */
export function requireFromVitest(root: string): NodeJS.Require {
  const require = NodeModule.createRequire(NodePath.join(root, "package.json"));
  return NodeModule.createRequire(require.resolve("vitest/package.json"));
}

export const importFromVitest = async (root: string, name: string) =>
  import(NodeURL.pathToFileURL(requireFromVitest(root).resolve(name)).href);
