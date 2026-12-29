import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { aliasFor, checkConventions } from "./check-conventions.ts";

const FILE = "packages/one/src/a.ts";
const check = (source: string, file = FILE) => checkConventions({ [file]: source });

NodeTest.test("names the modules of Node as the convention does", () => {
  const names = ["node:fs", "node:fs/promises", "node:child_process", "node:timers/promises"];
  NodeAssert.deepEqual(names.map(aliasFor), [
    "NodeFS",
    "NodeFSP",
    "NodeChildProcess",
    "NodeTimersPromises",
  ]);
});

NodeTest.test("finds each broken rule", () => {
  const broken: Record<string, RegExp> = {
    [`import { join } from "node:path";`]: /namespace with the name NodePath/,
    [`import * as fs from "node:fs";`]: /namespace with the name NodeFS/,
    [`import {\n  a,\n} from "left-pad";`]: /installs none/,
    [`import { b } from "../../two/src/b.ts";`]: /by its # name/,
    [`import { b } from "#one/b";`]: /relative path/,
    [`const value = input as any;`]: /not any/,
    [Array(5).fill("// why").join("\n")]: /at most 4 lines/,
    [`const text = "a \u2014 b";`]: /without a dash/,
  };
  for (const [source, expected] of Object.entries(broken)) {
    const problems = check(source);
    NodeAssert.equal(problems.length, 1, source);
    NodeAssert.match(problems[0] ?? "", expected);
  }
});

NodeTest.test("accepts code that follows the rules", () => {
  const source = [
    `import * as NodeFS from "node:fs";`,
    `import { b } from "#two/b";`,
    `import { c } from "./c.ts";`,
    ...Array(4).fill("// why"),
  ].join("\n");
  NodeAssert.deepEqual(check(source), []);
});

NodeTest.test("finds packages that import each other, but not through a test", () => {
  const files = {
    "packages/one/src/a.ts": `import { b } from "#two/b";`,
    "packages/two/src/b.ts": `import { c } from "#three/c";`,
  };
  const back = `import { a } from "#one/a";`;
  NodeAssert.deepEqual(checkConventions({ ...files, "packages/three/src/c.test.ts": back }), []);
  NodeAssert.deepEqual(checkConventions({ ...files, "packages/three/src/c.ts": back }), [
    "packages import each other: packages/one -> packages/two -> packages/three -> packages/one",
  ]);
});
