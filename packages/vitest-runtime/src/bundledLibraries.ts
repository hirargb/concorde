import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { requireFromVitest } from "#shared/projectRequire";

/**
 * Vitest 5 has its matchers, spies and snapshots inside its own files, and exports few of them. Each
 * list has the names of one file, so that a function of the same name in another file is not taken.
 */
const PRIVATE_NAMES = [
  [
    "GLOBAL_EXPECT",
    "SnapshotClient",
    "equals",
    "getState",
    "iterableEquality",
    "setState",
    "subsetEquality",
  ],
  ["format", "formatRegExp", "inspect", "truncateString"],
  ["NodeSnapshotEnvironment"],
  ["addSerializer"],
  ["stripSnapshotIndentation"],
] as const;

type PrivateName = (typeof PRIVATE_NAMES)[number][number];
/** Vitest has no types for its private names, so the caller says what it expects. */
export type BundledLibraries = Readonly<Record<PrivateName | "spies" | "index", unknown>>;

const PREFIX = "__ffci_";
const declares = (source: string, name: string) =>
  new RegExp(`^(?:const|class|(?:async )?function) ${name}\\b`, "m").test(source);

/** Loads the files of vitest itself, and exports the names above while Node loads them. */
export async function loadBundledLibraries(root: string): Promise<BundledLibraries> {
  const dist = NodePath.join(
    NodePath.dirname(requireFromVitest(root).resolve("vitest/package.json")),
    "dist",
  );
  const base = NodeURL.pathToFileURL(dist).href;
  const found = new Map<string, readonly PrivateName[]>();
  const hooks = NodeModule.registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (!url.startsWith(base) || loaded.format !== "module") return loaded;
      const source = Buffer.from(loaded.source as Uint8Array).toString();
      const names = PRIVATE_NAMES.find((list) => list.every((name) => declares(source, name)));
      if (!names) return loaded;
      found.set(url, names);
      const exports = names.map((name) => `${name} as ${PREFIX}${name}`).join(", ");
      return { ...loaded, source: `${source}\nexport { ${exports} };` };
    },
  });
  try {
    const index = await import(`${base}/index.js`);
    const spies = await import(`${base}/spy.js`);
    await import(`${base}/runtime.js`);
    const libraries: Record<string, unknown> = { index, spies };
    for (const [url, names] of found) {
      const file = await import(url);
      for (const name of names) libraries[name] = file[PREFIX + name];
    }
    const missing = PRIVATE_NAMES.flat().filter((name) => libraries[name] === undefined);
    if (missing.length > 0) throw new Error(`this vitest has no ${missing.join(", ")}`);
    return libraries as BundledLibraries;
  } finally {
    hooks.deregister();
  }
}
