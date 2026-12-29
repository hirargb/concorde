import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";
import * as NodeVM from "node:vm";

import { createProject, needsLibraries } from "#testkit/project";

import { FunctionCoverage } from "./coverage.ts";
import { type FunctionNode, readSegments } from "./functionTree.ts";
import { loadParser } from "./parser.ts";
import { coveredParts } from "./records.ts";

const count = ({ children }: FunctionNode): number =>
  children.reduce((sum, child) => sum + count(child), 1);

NodeTest.describe("the functions of a bundle", needsLibraries, () => {
  NodeTest.test("a change is seen in the function that has it, and in no other", async (t) => {
    const parse = await loadParser(createProject(t, {}));
    const read = (body: string) => {
      const [segment] = readSegments("/none", `\n// a.ts\n${body}`, ["a.ts"], parse);
      NodeAssert.ok(segment);
      return segment.tree;
    };
    const before = read(`function f(a) { return a + 1; }\nconst g = () => { return 2; };`);
    const after = read(`function f(a) { return a + 9; }\nconst g = () => { return 2; };`);
    NodeAssert.equal(after.hash, before.hash);
    NodeAssert.notEqual(after.children[0]?.hash, before.children[0]?.hash);
    NodeAssert.equal(after.children[1]?.hash, before.children[1]?.hash);
    // The name and the parameters are visible outside.
    const renamed = read(`function h(a) { return a + 1; }\nconst g = () => { return 2; };`);
    NodeAssert.notEqual(renamed.hash, before.hash);
    const strict = read(
      `"use strict";\nfunction f(a) { return a + 1; }\nconst g = () => { return 2; };`,
    );
    NodeAssert.equal(strict.hash, before.hash);
  });

  NodeTest.test(
    "the numbers that esbuild adds do not count, but another variable does",
    async (t) => {
      const parse = await loadParser(createProject(t, {}));
      const read = (code: string) => {
        const names = ["a.ts", "b.ts", "c.ts"];
        return new Map(
          readSegments("/none", code, names, parse).map(({ name, tree }) => [name, tree]),
        );
      };
      const caller = (name: string) => `\n// c.ts\nfunction run() { return ${name}(); }`;
      const a = (name: string) => `\n// a.ts\nfunction ${name}() { return 1; }`;
      const b = (name: string) => `\n// b.ts\nfunction ${name}() { return 2; }`;
      const first = read(a("find") + b("find2") + caller("find2")).get("c.ts");
      const swapped = read(a("find") + b("find2") + caller("find")).get("c.ts");
      NodeAssert.notEqual(swapped?.children[0]?.hash, first?.children[0]?.hash);
    },
  );

  NodeTest.test("a line inside a text is not the start of a module", async (t) => {
    const parse = await loadParser(createProject(t, {}));
    const code = "\n// a.ts\nconst text = `\n// b.md\n`;\nfunction f() {}";
    const segments = readSegments("/none", code, ["a.ts"], parse);
    NodeAssert.deepEqual(
      segments.map(({ name }) => name),
      ["a.ts"],
    );
  });

  NodeTest.test("each kind of function that ran is found", async (t) => {
    const parse = await loadParser(createProject(t, {}));
    const forms = {
      declaration: "function f() { mark; } f();",
      expression: "const f = function () { mark; }; f();",
      arrow: "const f = () => { mark; }; f();",
      "arrow without braces": "const f = (a) => (mark, a); f(1);",
      "arrow in an arrow": "const f = (a) => (b) => (mark, a + b); f(1)(2);",
      async: "const f = async () => { mark; }; f();",
      "async method": "const o = { async f() { mark; } }; o.f();",
      generator: "function* f() { mark; yield 1; } [...f()];",
      method: "const o = { f() { mark; } }; o.f();",
      "computed method": "const o = { ['f']() { mark; } }; o.f();",
      getter: "const o = { get f() { return mark; } }; o.f;",
      setter: "const o = { set f(v) { mark; } }; o.f = 1;",
      "class method": "class A { f() { mark; } } new A().f();",
      "static method": "class A { static f() { mark; } } A.f();",
      "static async method": "class A { static async f() { mark; } } A.f();",
      "private method": "class A { #f() { mark; } g() { this.#f(); } } new A().g();",
      "class getter": "class A { get f() { return mark; } } new A().f;",
      constructor: "class A { constructor() { mark; } } new A();",
      "derived constructor":
        "class A {} class B extends A { constructor() { super(); mark; } } new B();",
      field: "class A { f = mark; } new A();",
      "arrow in a field": "class A { f = () => { mark; }; } new A().f();",
      "static block": "class A { static { mark; } }",
      "default value": "function f(a = (() => mark)()) {} f();",
    };
    const header = "(function (mark) {";
    for (const [form, source] of Object.entries(forms)) {
      const read = (value: string) => {
        const code = `\n// a.ts\n${source.replace("mark", value)}\nfunction never() { return 0; }`;
        return { code, segments: readSegments("/none", code, ["a.ts"], parse) };
      };
      const { code, segments } = read("mark");
      const file = `${form}.js`;
      const coverage = new FunctionCoverage(file, header.length);
      const script = new NodeVM.Script(`${header}${code}\n})`, { filename: file });
      script.runInThisContext()(0);
      const covered = coveredParts(coverage.take(), segments);
      const changed = coveredParts(coverage.take(), read("mark + 1").segments);
      NodeAssert.deepEqual(changed, [], "a second read has nothing new");
      const [part] = covered;
      NodeAssert.ok(part, form);
      // The place that ran must be one whose hash the change of its code changes.
      const [, ...entries] = part;
      const after = read("mark + 1").segments[0]?.tree;
      const isSeen = entries.some((place, index) => {
        if (index % 2 === 1) return false;
        const steps = place.split(".").filter(Boolean);
        const node = steps.reduce<FunctionNode | undefined>(
          (found, step) => found?.children[Number(step)],
          after,
        );
        return node?.hash !== entries[index + 1];
      });
      NodeAssert.ok(isSeen, `${form}: a change of the code that ran is not seen`);
      const all = segments[0] ? count(segments[0].tree) : 0;
      NodeAssert.ok(entries.length / 2 < all, `${form}: the function that never ran is left out`);
    }
  });
});

NodeTest.test("the parser is a part of the project's vite", needsLibraries, async (t) => {
  const parse = await loadParser(createProject(t, {}));
  NodeAssert.equal(parse("let a = 1;").type, "Program");
});
