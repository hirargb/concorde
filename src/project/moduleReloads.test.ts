import assert from "node:assert/strict";
import { test } from "node:test";

import { findReloads, needsVitest, rewriteReloads } from "./moduleReloads.ts";

test("only plain import calls are reloaded, and every other form goes to vitest", () => {
  const reset = "vi.resetModules();";
  assert.equal(needsVitest(`await import("./a")`), false);
  assert.equal(needsVitest(`${reset} await import("./a"); const f = () => import('b');`), false);
  assert.equal(needsVitest(`${reset} await import(name)`), true);
  assert.equal(needsVitest(`${reset} let a: import("./a").Type;`), true);
  assert.equal(needsVitest(`vi.mock("./a")`), true);
  assert.equal(needsVitest(`vi.hoisted(() => 1)`), true);
});

test("a file without a reset has nothing to reload", () => {
  assert.deepEqual(findReloads(`await import("./a")`), []);
  assert.deepEqual(findReloads(`vi.resetModules(); await import("./a"); await import("./a")`), [
    "./a",
  ]);
});

test("the import call becomes a reload with the file and the module", () => {
  assert.equal(
    rewriteReloads(`const a = await import("./a");`, "/t.ts", "reload"),
    String.raw`const a = await reload("[\"/t.ts\",\"./a\"]");`,
  );
});
