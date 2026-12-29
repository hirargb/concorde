import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { type RunReport, runTests } from "#runner/runTests";
import { createProject, createVitestProject, needsLibraries } from "#testkit/project";

const run = (root: string) => runTests({ root, workers: 1, confirm: false, changed: true });

const filesThatRan = ({ files }: RunReport) =>
  files
    .filter(({ isReused }) => !isReused)
    .map(({ file }) => NodePath.basename(file).split(".")[0]);

function edit(root: string, file: string, from: string, to: string): void {
  const target = NodePath.join(root, file);
  const source = NodeFS.readFileSync(target, "utf8");
  NodeAssert.ok(source.includes(from), `${file} has no ${from}`);
  NodeFS.writeFileSync(target, source.replace(from, to));
}

const MATH = `
  export const double = (x: number) => x * 2;
  export function half(x: number) {
    return x / 2;
  }
  export const LIMITS = Object.freeze({ most: 10 });
  export const unused = { most: 20 };
`;
const spec = (name: string, call: string) => `
  import { readFileSync } from "node:fs";
  import { expect, it } from "vitest";
  import { double, half, LIMITS } from "../src/math";
  it("${name}", () => { expect(${call}).toBe(4); });
`;
const PROJECT = {
  "yarn.lock": "one",
  "vitest.config.mts": "export default {};",
  "src/math.ts": MATH,
  "data.txt": "4",
  "test/double.test.ts": spec("double", "double(2)"),
  "test/half.test.ts": spec("half", "half(8)"),
  "test/reads.test.ts": spec(
    "reads",
    `Number(readFileSync(new URL("../data.txt", import.meta.url), "utf8"))`,
  ),
};

NodeTest.describe("a run of the changed files only", needsLibraries, () => {
  NodeTest.test(
    "runs the files that the change of a function affects, and reports all",
    async (t) => {
      const root = createVitestProject(t, PROJECT);
      NodeAssert.deepEqual(filesThatRan(await run(root)), ["double", "half", "reads"]);

      const again = await run(root);
      NodeAssert.deepEqual(filesThatRan(again), []);
      NodeAssert.equal(again.counts.passed, 3);
      NodeAssert.equal(again.ok, true);

      edit(root, "src/math.ts", "x / 2", "x / 4");
      const broken = await run(root);
      NodeAssert.deepEqual(filesThatRan(broken), ["half"]);
      NodeAssert.equal(broken.reasons.get("test/half.test.ts"), "src/math.ts changed");
      NodeAssert.equal(broken.ok, false);
      // A failure is never kept as a result.
      NodeAssert.deepEqual(filesThatRan(await run(root)), ["half"]);
      edit(root, "src/math.ts", "x / 4", "x / 2");
      NodeAssert.deepEqual(filesThatRan(await run(root)), []);
    },
  );

  NodeTest.test("runs every file that uses a module when the top of it changes", async (t) => {
    const root = createVitestProject(t, PROJECT);
    await run(root);
    edit(root, "src/math.ts", "most: 20", "most: 21");
    NodeAssert.deepEqual(filesThatRan(await run(root)), [], "nothing uses this value");
    edit(root, "src/math.ts", "most: 10", "most: 11");
    NodeAssert.deepEqual(filesThatRan(await run(root)), ["double", "half"]);
  });

  NodeTest.test(
    "follows the files that a test reads, its own text, and the packages",
    async (t) => {
      const root = createVitestProject(t, PROJECT);
      await run(root);
      edit(root, "data.txt", "4", "5");
      const report = await run(root);
      NodeAssert.deepEqual(filesThatRan(report), ["reads"]);
      NodeAssert.equal(report.reasons.get("test/reads.test.ts"), "data.txt changed");
      NodeAssert.equal(report.ok, false);
      edit(root, "data.txt", "5", "4");
      edit(root, "test/double.test.ts", "double(2)", "double(1 + 1)");
      NodeAssert.deepEqual(filesThatRan(await run(root)), ["double"]);
      edit(root, "yarn.lock", "one", "two");
      NodeAssert.deepEqual(filesThatRan(await run(root)), ["double", "half", "reads"]);
    },
  );

  NodeTest.test("a new file runs, and the others do not", async (t) => {
    const root = createVitestProject(t, PROJECT);
    await run(root);
    NodeFS.writeFileSync(NodePath.join(root, "test/more.test.ts"), spec("more", "double(2)"));
    NodeAssert.deepEqual(filesThatRan(await run(root)), ["more"]);
  });

  NodeTest.test("a file whose inputs are not known always runs", async (t) => {
    const root = createVitestProject(t, {
      ...PROJECT,
      "test/starts.test.ts": `
        import { execFileSync } from "node:child_process";
        import { expect, it } from "vitest";
        it("starts", () => { expect(String(execFileSync("echo", ["4"]))).toBe("4\\n"); });
      `,
    });
    await run(root);
    const report = await run(root);
    NodeAssert.deepEqual(filesThatRan(report), ["starts"]);
    NodeAssert.match(report.reasons.get("test/starts.test.ts") ?? "", /child_process/);
  });

  NodeTest.test(
    "a record that is broken, or a project without a lockfile, runs every file",
    async (t) => {
      const root = createVitestProject(t, PROJECT);
      await run(root);
      const file = NodePath.join(root, "node_modules/.cache/ffci/selection.json");
      const saved = JSON.parse(NodeFS.readFileSync(file, "utf8"));
      for (const broken of ["", "null", "{}", JSON.stringify({ ...saved, parts: [] })]) {
        NodeFS.writeFileSync(file, broken);
        const report = await run(root);
        NodeAssert.equal(filesThatRan(report).length, 3, broken);
        NodeAssert.equal(report.selectionProblem, null);
      }
      NodeAssert.deepEqual(filesThatRan(await run(root)), []);
      NodeFS.renameSync(NodePath.join(root, "yarn.lock"), NodePath.join(root, "old.lock"));
      const report = await run(root);
      NodeAssert.equal(filesThatRan(report).length, 3);
      NodeAssert.equal(report.selectionProblem, "the project has no lockfile");
    },
  );

  NodeTest.test("a Worker's test depends on the variables that it reads", async (t) => {
    const wrangler = (first: string, second: string) =>
      `{ "main": "src/index.ts", "vars": { "FIRST": "${first}", "SECOND": "${second}" } }`;
    const root = createProject(
      t,
      {
        first: `it("first", () => { expect(env.FIRST).toBeTypeOf("string"); });`,
        second: `it("second", () => { expect(env.SECOND).toBeTypeOf("string"); });`,
        all: `it("all", () => { expect({ ...env }).toHaveProperty("FIRST"); });`,
      },
      { "wrangler.jsonc": wrangler("a", "b"), "yarn.lock": "" },
    );
    await run(root);
    NodeFS.writeFileSync(NodePath.join(root, "wrangler.jsonc"), wrangler("a", "c"));
    const report = await run(root);
    NodeAssert.deepEqual(filesThatRan(report), ["all", "second"]);
    NodeAssert.equal(report.reasons.get("test/second.spec.ts"), "variable SECOND changed");
  });
});
