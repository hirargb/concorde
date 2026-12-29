import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { readModuleUse, rewriteModuleUse } from "./moduleReloads.ts";

const needsVitest = (source: string) => readModuleUse(source).needsVitest;

NodeTest.test("only plain import calls are reloaded, and every other form goes to vitest", () => {
  const reset = "vi.resetModules();";
  NodeAssert.equal(needsVitest(`await import("./a")`), false);
  NodeAssert.equal(
    needsVitest(`${reset} await import("./a"); const f = () => import('b');`),
    false,
  );
  NodeAssert.equal(needsVitest(`${reset} await import(name)`), true);
  NodeAssert.equal(needsVitest(`${reset} let a: import("./a").Type;`), true);
  NodeAssert.equal(needsVitest(`vi.mock("./a")`), true);
  NodeAssert.equal(needsVitest(`vi.hoisted(() => 1)`), true);
  NodeAssert.equal(needsVitest(`vi.mock("./a"); await vi.importActual("./a")`), true);
  NodeAssert.equal(needsVitest(`await vi.importActual(name)`), true);
});

NodeTest.test("a file without a reset has nothing to reload", () => {
  NodeAssert.deepEqual(readModuleUse(`await import("./a")`), {
    needsVitest: false,
    reloads: [],
    needsRewrite: false,
  });
  const twice = `vi.resetModules(); await import("./a"); await import("./a")`;
  NodeAssert.deepEqual(readModuleUse(twice).reloads, ["./a"]);
});

NodeTest.test("the import call becomes a reload with the file and the module", () => {
  NodeAssert.equal(
    rewriteModuleUse(`vi.resetModules(); await import("./a");`, "/t.ts", "reload"),
    String.raw`vi.resetModules(); await reload("[\"/t.ts\",\"./a\"]");`,
  );
});

NodeTest.test("importActual without a mock becomes an import with the same number of lines", () => {
  const source = `await vi.importActual<typeof import('./a')>(\n  './a',\n)`;
  NodeAssert.equal(readModuleUse(source).needsVitest, false);
  NodeAssert.equal(readModuleUse(source).needsRewrite, true);
  NodeAssert.equal(rewriteModuleUse(source, "/t.ts", "reload"), `await import("./a"\n\n)`);
});
