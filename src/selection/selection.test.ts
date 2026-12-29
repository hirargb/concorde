import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, test } from "node:test";

import { createProject, createVitestProject, needsLibraries } from "../../testkit/project.ts";
import { type RunReport, runTests } from "../runTests.ts";

const run = (root: string) => runTests({ root, workers: 1, confirm: false, changed: true });

const filesThatRan = ({ files }: RunReport) =>
  files.filter(({ isReused }) => !isReused).map(({ file }) => path.basename(file).split(".")[0]);

function edit(root: string, file: string, from: string, to: string): void {
  const target = path.join(root, file);
  const source = fs.readFileSync(target, "utf8");
  assert.ok(source.includes(from), `${file} has no ${from}`);
  fs.writeFileSync(target, source.replace(from, to));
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

describe("a run of the changed files only", needsLibraries, () => {
  test("runs the files that the change of a function affects, and reports all", async (t) => {
    const root = createVitestProject(t, PROJECT);
    assert.deepEqual(filesThatRan(await run(root)), ["double", "half", "reads"]);

    const again = await run(root);
    assert.deepEqual(filesThatRan(again), []);
    assert.equal(again.counts.passed, 3);
    assert.equal(again.ok, true);

    edit(root, "src/math.ts", "x / 2", "x / 4");
    const broken = await run(root);
    assert.deepEqual(filesThatRan(broken), ["half"]);
    assert.equal(broken.reasons.get("test/half.test.ts"), "src/math.ts changed");
    assert.equal(broken.ok, false);
    // A failure is never kept as a result.
    assert.deepEqual(filesThatRan(await run(root)), ["half"]);
    edit(root, "src/math.ts", "x / 4", "x / 2");
    assert.deepEqual(filesThatRan(await run(root)), []);
  });

  test("runs every file that uses a module when the top of it changes", async (t) => {
    const root = createVitestProject(t, PROJECT);
    await run(root);
    edit(root, "src/math.ts", "most: 20", "most: 21");
    assert.deepEqual(filesThatRan(await run(root)), [], "nothing uses this value");
    edit(root, "src/math.ts", "most: 10", "most: 11");
    assert.deepEqual(filesThatRan(await run(root)), ["double", "half"]);
  });

  test("follows the files that a test reads, its own text, and the packages", async (t) => {
    const root = createVitestProject(t, PROJECT);
    await run(root);
    edit(root, "data.txt", "4", "5");
    const report = await run(root);
    assert.deepEqual(filesThatRan(report), ["reads"]);
    assert.equal(report.reasons.get("test/reads.test.ts"), "data.txt changed");
    assert.equal(report.ok, false);
    edit(root, "data.txt", "5", "4");
    edit(root, "test/double.test.ts", "double(2)", "double(1 + 1)");
    assert.deepEqual(filesThatRan(await run(root)), ["double"]);
    edit(root, "yarn.lock", "one", "two");
    assert.deepEqual(filesThatRan(await run(root)), ["double", "half", "reads"]);
  });

  test("a new file runs, and the others do not", async (t) => {
    const root = createVitestProject(t, PROJECT);
    await run(root);
    fs.writeFileSync(path.join(root, "test/more.test.ts"), spec("more", "double(2)"));
    assert.deepEqual(filesThatRan(await run(root)), ["more"]);
  });

  test("a file whose inputs are not known always runs", async (t) => {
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
    assert.deepEqual(filesThatRan(report), ["starts"]);
    assert.match(report.reasons.get("test/starts.test.ts") ?? "", /child_process/);
  });

  test("a record that is broken, or a project without a lockfile, runs every file", async (t) => {
    const root = createVitestProject(t, PROJECT);
    await run(root);
    const file = path.join(root, "node_modules/.cache/ffci/selection.json");
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const broken of ["", "null", "{}", JSON.stringify({ ...saved, parts: [] })]) {
      fs.writeFileSync(file, broken);
      const report = await run(root);
      assert.equal(filesThatRan(report).length, 3, broken);
      assert.equal(report.selectionProblem, null);
    }
    assert.deepEqual(filesThatRan(await run(root)), []);
    fs.renameSync(path.join(root, "yarn.lock"), path.join(root, "old.lock"));
    const report = await run(root);
    assert.equal(filesThatRan(report).length, 3);
    assert.match(report.selectionProblem ?? "", /no lockfile/);
  });

  test("a Worker's test depends on the variables that it reads", async (t) => {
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
    fs.writeFileSync(path.join(root, "wrangler.jsonc"), wrangler("a", "c"));
    const report = await run(root);
    assert.deepEqual(filesThatRan(report), ["all", "second"]);
    assert.equal(report.reasons.get("test/second.spec.ts"), "variable SECOND changed");
  });
});
