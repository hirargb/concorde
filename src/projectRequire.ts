import { createRequire } from "node:module";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

/** Loads packages as the vitest of the tested project would, so both use the same copies. */
export function requireFromVitest(root: string): NodeJS.Require {
  const require = createRequire(path.join(root, "package.json"));
  return createRequire(require.resolve("vitest/package.json"));
}

export const importFromVitest = async (root: string, name: string) =>
  import(pathToFileURL(requireFromVitest(root).resolve(name)).href);
