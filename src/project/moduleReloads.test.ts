import assert from "node:assert/strict";
import { test } from "node:test";

import { readModuleUse, rewriteModuleUse } from "./moduleReloads.ts";

const needsVitest = (source: string) => readModuleUse(source).needsVitest;

test("only plain import calls are reloaded, and every other form goes to vitest", () => {
  const reset = "vi.resetModules();";
  assert.equal(needsVitest(`await import("./a")`), false);
  assert.equal(needsVitest(`${reset} await import("./a"); const f = () => import('b');`), false);
  assert.equal(needsVitest(`${reset} await import(name)`), true);
  assert.equal(needsVitest(`${reset} let a: import("./a").Type;`), true);
  assert.equal(needsVitest(`vi.mock("./a")`), true);
  assert.equal(needsVitest(`vi.hoisted(() => 1)`), true);
  assert.equal(needsVitest(`vi.mock("./a"); await vi.importActual("./a")`), true);
  assert.equal(needsVitest(`await vi.importActual(name)`), true);
});

test("a file without a reset has nothing to reload", () => {
  assert.deepEqual(readModuleUse(`await import("./a")`), {
    needsVitest: false,
    reloads: [],
    needsRewrite: false,
  });
  const twice = `vi.resetModules(); await import("./a"); await import("./a")`;
  assert.deepEqual(readModuleUse(twice).reloads, ["./a"]);
});

test("the import call becomes a reload with the file and the module", () => {
  assert.equal(
    rewriteModuleUse(`vi.resetModules(); await import("./a");`, "/t.ts", "reload"),
    String.raw`vi.resetModules(); await reload("[\"/t.ts\",\"./a\"]");`,
  );
});

test("importActual without a mock becomes an import with the same number of lines", () => {
  const source = `await vi.importActual<typeof import('./a')>(\n  './a',\n)`;
  assert.equal(readModuleUse(source).needsVitest, false);
  assert.equal(readModuleUse(source).needsRewrite, true);
  assert.equal(rewriteModuleUse(source, "/t.ts", "reload"), `await import("./a"\n\n)`);
});
