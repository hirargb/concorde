import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { expandGlobImports } from "./globImports.ts";

NodeTest.test("a raw glob becomes one import for each file", () => {
  const source =
    "const files = import.meta.glob('./glob*.ts', { query: '?raw', import: 'default', eager: true });";
  NodeAssert.equal(
    expandGlobImports(source, import.meta.filename),
    [
      'const files = ({"./globImports.test.ts": __glob0, "./globImports.ts": __glob1});',
      'import __glob0 from "./globImports.test.ts?raw";',
      'import __glob1 from "./globImports.ts?raw";',
    ].join("\n"),
  );
});

NodeTest.test("any other form of glob stops the build", () => {
  for (const call of [
    "import.meta.glob('./*.ts')",
    "import.meta.glob('./*.ts', { eager: true })",
  ]) {
    NodeAssert.throws(() => expandGlobImports(call, "a.ts"), /unsupported/);
  }
});
