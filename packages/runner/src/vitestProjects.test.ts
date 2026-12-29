import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { type FileResult, labelOf } from "#shared/results";
import { createVitestProject, needsLibraries, needsReact } from "#testkit/project";

import { runWithVitest } from "./confirm.ts";
import { readPlan } from "./plan.ts";
import { type RunOptions, runTests } from "./runTests.ts";

const run = (root: string, options: Partial<RunOptions> = {}) =>
  runTests({ root, workers: 1, confirm: false, ...options });

const statuses = (files: readonly FileResult[]) =>
  files
    .flatMap(({ file, tests }) => tests.map(({ name, status }) => `${file} > ${name}: ${status}`))
    .sort();

const config = (test: string, rest = "") => `
  import { defineConfig } from "vitest/config";
  export default defineConfig({ ${rest} test: { include: ["test/**/*.test.{ts,tsx}"], ${test} } });
`;

/** One file for each part of the vitest API that this tool copies, with tests that must fail. */
const PARITY_FILES = {
  "vitest.config.ts": config(`setupFiles: ["./setup.ts"], testTimeout: 400,`),
  "setup.ts": `
    import { expect } from "vitest";
    globalThis.fromSetup = "ready";
    expect.extend({ toBeEven: (n) => ({ pass: n % 2 === 0, message: () => n + " is odd" }) });
  `,
  "test/titles.test.ts": `
    import { describe, expect, it, test } from "vitest";
    it("runs the setup file", () => expect(globalThis.fromSetup).toBe("ready"));
    it("has the matcher of the setup file", () => expect(2).toBeEven());
    it("fails with that matcher", () => expect(3).toBeEven());
    it.each([[1, "a"], [2, "b"]])("list %i %s", (n, s) => expect(s).toBe("ab"[n - 1]));
    it.each([{ x: 1 }, { x: 2 }])("object $x", ({ x }) => expect(x).toBe(1));
    describe.each(["p", "q"])("suite %s", (s) => it("inner", () => expect(s).toBe("p")));
    it.fails("fails as expected", () => expect(1).toBe(2));
    it.fails("does not fail", () => {});
    it.skipIf(true)("skipped", () => {});
    it.runIf(true)("run", () => {});
    it.todo("later");
    test("skips itself", ({ skip }) => skip());
  `,
  "test/hooks.test.ts": `
    import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
    const order = [];
    beforeEach(({ task }) => { order.push(task.name); return () => order.push("undo"); });
    afterEach(() => { order.push("after"); });
    it("one", () => { onTestFinished(() => { order.push("finished"); }); });
    it("two", () => expect(order).toEqual(["one", "after", "undo", "finished", "two"]));
    describe("broken hook", () => {
      beforeAll(() => { throw new Error("no setup"); });
      it("does not run", () => {});
    });
  `,
  "test/snapshots.test.ts": `
    import { expect, it } from "vitest";
    it("inline", () => expect({ a: 1 }).toMatchInlineSnapshot(\`
      {
        "a": 1,
      }
    \`));
    it("wrong inline", () => expect({ a: 2 }).toMatchInlineSnapshot(\`"other"\`));
    it("after an await", async () => { await null; expect("x").toMatchInlineSnapshot(\`"x"\`); });
    it("stored", () => expect([1]).toMatchSnapshot());
    it("wrong stored", () => expect([1]).toMatchSnapshot());
    it("error", () => expect(() => { throw new Error("no"); }).toThrowErrorMatchingInlineSnapshot(\`[Error: no]\`));
  `,
  "test/__snapshots__/snapshots.test.ts.snap": `// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html

exports[\`stored 1\`] = \`
[
  1,
]
\`;

exports[\`wrong stored 1\`] = \`
[
  2,
]
\`;
`,
  "src/counter.ts": `let count = 0; export const next = () => ++count;`,
  "test/reload.test.ts": `
    import { beforeEach, describe, expect, it, vi } from "vitest";
    import { next } from "../src/counter";
    it("shares the module before a reset", async () => {
      next();
      expect((await import("../src/counter")).next()).toBe(2);
    });
    describe("after a reset", () => {
      beforeEach(() => { vi.resetModules(); });
      it("is new", async () => expect((await import("../src/counter")).next()).toBe(1));
      it("is new again, and then stays", async () => {
        const first = await import("../src/counter");
        first.next();
        expect((await import("../src/counter")).next()).toBe(2);
        expect(next()).toBe(3);
      });
      it("is not the old one", async () => expect((await import("../src/counter")).next()).toBe(9));
    });
  `,
  "test/retry.test.ts": `
    import { afterEach, beforeEach, describe, expect, it } from "vitest";
    const seen: string[] = [];
    let tries = 0;
    beforeEach(() => { seen.push("b"); return () => { seen.push("c"); }; });
    afterEach(() => { seen.push("a"); });
    it("passes the third time", { retry: 2 }, ({ onTestFailed, onTestFinished }) => {
      onTestFailed(() => { seen.push("x"); });
      onTestFinished(() => { seen.push("f"); });
      if (++tries < 3) throw new Error("not yet");
    });
    it("ran the hooks for each try", () => {
      expect(seen.join("")).toBe("bacfxbacfxbacfb");
    });
    describe("a suite gives its options", { retry: 1, timeout: 60 }, () => {
      let runs = 0;
      it("retry", () => { if (++runs < 2) throw new Error("not yet"); });
      it("timeout", () => new Promise((resolve) => setTimeout(resolve, 400)));
      it("its own timeout", () => new Promise((resolve) => setTimeout(resolve, 100)), 900);
    });
  `,
  "test/actual.test.ts": `
    import { expect, it, vi } from "vitest";
    import { next } from "../src/counter";
    it("gets the module itself", async () => {
      const actual = await vi.importActual<typeof import("../src/counter")>(
        "../src/counter",
      );
      expect(actual.next).toBe(next);
    });
  `,
  "test/time.test.ts": `
    import { afterEach, expect, it, vi } from "vitest";
    afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
    it("fake timers", () => {
      vi.useFakeTimers(); vi.setSystemTime(1000);
      const spy = vi.fn(); setTimeout(spy, 500);
      vi.advanceTimersByTime(499); expect(spy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1); expect(spy).toHaveBeenCalledOnce();
      expect(Date.now()).toBe(1500);
    });
    it("real time again", () => expect(Date.now()).toBeGreaterThan(1e12));
    it("stubs", () => {
      vi.stubGlobal("answer", 42); vi.stubEnv("ANSWER", "42");
      expect([answer, process.env.ANSWER]).toEqual([42, "42"]);
    });
    it("stubs are gone", () => expect([typeof answer, process.env.ANSWER]).toEqual(["undefined", undefined]));
    it("waits", async () => {
      let ready = false; setTimeout(() => { ready = true; }, 20);
      await vi.waitFor(() => expect(ready).toBe(true));
    });
    it("times out", () => new Promise(() => {}));
  `,
};

NodeTest.describe("plain vitest projects", needsLibraries, () => {
  NodeTest.test("each result is the same as in vitest", async (t) => {
    const root = createVitestProject(t, PARITY_FILES);
    const files = Object.keys(PARITY_FILES).filter((name) => name.endsWith(".test.ts"));
    const [fast, original] = await Promise.all([
      run(root),
      runWithVitest({ root, project: null, projectRoot: root }, files),
    ]);
    const expected = statuses(original);
    NodeAssert.ok(expected.some((line) => line.endsWith(": failed")));
    NodeAssert.ok(expected.some((line) => line.endsWith(": passed")));
    NodeAssert.deepEqual(statuses(fast.files), expected);
  });

  NodeTest.test("a file leaves nothing behind for the next file", async (t) => {
    const spec = `
      import { expect, it } from "vitest";
      it("starts clean", () => {
        expect([globalThis.left, process.env.LEFT, Array.prototype.left]).toEqual([undefined, undefined, undefined]);
        globalThis.left = 1; process.env.LEFT = "1";
        setTimeout(() => { throw new Error("a timer of an old file"); }, 5);
      });
    `;
    const wait = `
      import { it } from "vitest";
      it("waits", () => new Promise((resolve) => setTimeout(resolve, 50)));
    `;
    const root = createVitestProject(t, {
      "vitest.config.ts": config(""),
      "test/a.test.ts": spec,
      "test/b.test.ts": spec,
      "test/c.test.ts": wait,
    });
    const report = await run(root);
    NodeAssert.equal(report.ok, true, JSON.stringify(report.files, null, 2));
  });

  NodeTest.test("a spy that a file does not restore is gone in the next file", async (t) => {
    const spec = `
      import { expect, it, vi } from "vitest";
      it("starts without spies", () => {
        expect(vi.isMockFunction(Math.random)).toBe(false);
        expect(vi.isMockFunction(JSON.stringify)).toBe(false);
        vi.spyOn(Math, "random").mockReturnValue(7);
        vi.spyOn(JSON, "stringify");
        expect(Math.random()).toBe(7);
      });
    `;
    const root = createVitestProject(t, {
      "vitest.config.ts": config(""),
      "test/a.test.ts": spec,
      "test/b.test.ts": spec,
    });
    const report = await run(root);
    NodeAssert.equal(report.counts.passed, 2, JSON.stringify(report.files, null, 2));
  });

  NodeTest.test("a missing module fails only its own file, also behind an alias", async (t) => {
    const root = createVitestProject(t, {
      "vitest.config.ts": config(
        "",
        `resolve: { alias: { "@": "/src", "vitest/gone": "/src/gone.ts" } },`,
      ),
      "test/missing.test.ts": `import "no-such-package"; import { it } from "vitest"; it("a", () => {});`,
      "test/alias.test.ts": `import "vitest/gone"; import { it } from "vitest"; it("b", () => {});`,
      "test/good.test.ts": `import { it } from "vitest"; it("c", () => {});`,
    });
    const { files } = await run(root);
    const errors = files.map(({ file, error }) => [file, error !== null]);
    NodeAssert.deepEqual(errors, [
      ["test/alias.test.ts", true],
      ["test/good.test.ts", false],
      ["test/missing.test.ts", true],
    ]);
  });

  NodeTest.test("a syntax error stops the run and names the file and the line", async (t) => {
    const root = createVitestProject(t, {
      "vitest.config.ts": config(""),
      "test/a.test.ts": `import { it } from "vitest";\nit("a", () => {`,
    });
    await NodeAssert.rejects(run(root), /^ProjectError: cannot compile[^]*test\/a\.test\.ts:2:/);
  });

  NodeTest.test("an option that this tool does not know stops the run", async (t) => {
    const spec = `import { it } from "vitest"; it("a", () => {});`;
    for (const [test, rest] of [
      [`sequence: { shuffle: true },`, ""],
      ["", `plugins: [{ name: "own-plugin" }],`],
    ] as const) {
      const root = createVitestProject(t, {
        "vitest.config.ts": config(test, rest),
        "test/a.test.ts": spec,
      });
      await NodeAssert.rejects(run(root), /sequence|own-plugin/);
    }
  });
});

NodeTest.describe("vitest decides what this tool cannot", needsLibraries, () => {
  const FILES = {
    "vitest.config.ts": config(""),
    "src/value.ts": `export const value = 1;`,
    "test/mock.test.ts": `
      import { expect, it, vi } from "vitest";
      import { value } from "../src/value";
      vi.mock("../src/value", () => ({ value: 2 }));
      it("mocked", () => expect(value).toBe(2));
    `,
    "test/plain.test.ts": `import { it } from "vitest"; it("plain", () => {});`,
  };

  NodeTest.test("a file that replaces a module runs in vitest, and the others here", async (t) => {
    const report = await run(createVitestProject(t, FILES), { confirm: true });
    NodeAssert.equal(report.ok, true, JSON.stringify(report.files, null, 2));
    NodeAssert.deepEqual(
      report.files.map(({ file, runner }) => [file, runner]),
      [
        ["test/mock.test.ts", "vitest"],
        ["test/plain.test.ts", "ffci"],
      ],
    );
  });

  NodeTest.test(
    "a file that only vitest can run starts there next time, until it changes",
    async (t) => {
      const spec = `
      import { expect, it } from "vitest";
      it("needs the worker of vitest", () => expect(globalThis.__vitest_worker__).toBeDefined());
    `;
      const root = createVitestProject(t, {
        ...FILES,
        "test/special.test.ts": spec,
      });
      const cache = NodePath.join(root, "cache");
      const vitestFiles = () =>
        JSON.parse(NodeFS.readFileSync(NodePath.join(cache, "plan.json"), "utf8")).vitestFiles;
      NodeAssert.equal((await run(root, { confirm: true, cache })).ok, true);
      const { "test/special.test.ts": hash } = vitestFiles();
      NodeAssert.ok(hash);
      NodeAssert.equal((await run(root, { confirm: true, cache })).ok, true);
      NodeAssert.equal(vitestFiles()["test/special.test.ts"], hash);

      // A plan of another version of this tool counts for nothing.
      const planFile = NodePath.join(cache, "plan.json");
      const plan = JSON.parse(NodeFS.readFileSync(planFile, "utf8"));
      const wrong = { ...plan, version: "old", vitestFiles: { "test/plain.test.ts": "any" } };
      NodeAssert.equal(readPlan(cache).vitestFiles["test/special.test.ts"], hash);
      NodeFS.writeFileSync(planFile, JSON.stringify(wrong));
      NodeAssert.deepEqual(readPlan(cache).vitestFiles, {});
      NodeFS.writeFileSync(planFile, JSON.stringify(plan));

      const file = NodePath.join(root, "test/special.test.ts");
      NodeFS.writeFileSync(file, `import { it } from "vitest"; it("is plain now", () => {});`);
      const report = await run(root, { confirm: true, cache });
      const special = report.files.find((result) => result.file === "test/special.test.ts");
      NodeAssert.equal(special?.runner, "ffci");
      NodeAssert.equal(vitestFiles()["test/special.test.ts"], undefined);
    },
  );

  NodeTest.test("a real failure stays a failure, in both runners", async (t) => {
    const root = createVitestProject(t, {
      ...FILES,
      "src/value.ts": `export const value = 3;`,
      "test/mock.test.ts": FILES["test/mock.test.ts"].replace("toBe(2)", "toBe(1)"),
      "test/wrong.test.ts": `import { expect, it } from "vitest"; it("wrong", () => expect(1).toBe(2));`,
    });
    const report = await run(root, { confirm: true });
    NodeAssert.equal(report.ok, false);
    NodeAssert.deepEqual(statuses(report.files), [
      "test/mock.test.ts > mocked: failed",
      "test/plain.test.ts > plain: passed",
      "test/wrong.test.ts > wrong: failed",
    ]);
  });
});

NodeTest.test(
  "a React component renders in jsdom, and each file gets a new document",
  needsReact,
  async (t) => {
    const spec = `
    import { act } from "react";
    import { createRoot } from "react-dom/client";
    import { expect, it } from "vitest";
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const Hello = ({ name }: { name: string }) => <p>Hello {name}</p>;
    it("renders", async () => {
      expect(document.body.innerHTML).toBe("");
      const element = document.body.appendChild(document.createElement("div"));
      await act(async () => createRoot(element).render(<Hello name="Ada" />));
      expect(document.body.textContent).toBe("Hello Ada");
    });
  `;
    const root = createVitestProject(
      t,
      {
        "vitest.config.ts": config(`environment: "jsdom",`, `esbuild: { jsx: "automatic" },`),
        "test/a.test.tsx": spec,
        "test/b.test.tsx": spec,
      },
      ["jsdom", "react", "react-dom", "scheduler"],
    );
    const report = await run(root);
    NodeAssert.equal(report.ok, true, JSON.stringify(report.files, null, 2));
    NodeAssert.equal(report.counts.passed, 2);
  },
);

NodeTest.describe("a config with several projects", needsLibraries, () => {
  const config = `
    import { defineConfig } from "vitest/config";
    export default defineConfig({
      test: {
        env: { FROM: "main" },
        exclude: ["**/left-out.test.ts"],
        projects: [
          "packages/*",
          { extends: true, test: { name: "extended", include: ["shared/*.test.ts"] } },
          async () => ({ test: { name: "alone", include: ["shared/one.test.ts"], env: { FROM: "own" } } }),
        ],
      },
    });
  `;
  const fromTest = (expected: string) =>
    `import { expect, it } from "vitest";
    it("reads the variable", () => expect(process.env.FROM).toBe(${expected}));
    it("fails", () => { throw new Error("here"); });`;
  const files = {
    "vitest.config.ts": config,
    "packages/a/package.json": `{ "name": "@scope/a" }`,
    "packages/a/vitest.config.ts": `export default { test: { env: { FROM: "a" }, globals: true } };`,
    "packages/a/src/a.test.ts": `it("has globals and its own settings", () => expect(process.env.FROM).toBe("a"));`,
    "packages/b/test/b.test.ts": fromTest(`"main"`),
    "shared/one.test.ts": fromTest(`"main"`),
    "shared/left-out.test.ts": `throw new Error("this file is excluded");`,
  };
  const summarize = (results: readonly FileResult[]) =>
    results
      .flatMap((result) =>
        result.tests.map(({ name, status }) => `${labelOf(result)} > ${name}: ${status}`),
      )
      .sort();

  NodeTest.test("each project has its own files and settings, as in vitest", async (t) => {
    const root = createVitestProject(t, files);
    const report = await run(root);
    NodeAssert.deepEqual(summarize(report.files), [
      "|@scope/a| packages/a/src/a.test.ts > has globals and its own settings: passed",
      "|alone| shared/one.test.ts > fails: failed",
      "|alone| shared/one.test.ts > reads the variable: failed",
      "|b| packages/b/test/b.test.ts > fails: failed",
      "|b| packages/b/test/b.test.ts > reads the variable: passed",
      "|extended| shared/one.test.ts > fails: failed",
      "|extended| shared/one.test.ts > reads the variable: passed",
    ]);
    // Vitest gets the name of the project, so it gives the result of the right one.
    const confirmed = await run(root, { confirm: true });
    NodeAssert.deepEqual(summarize(confirmed.files), summarize(report.files));
    NodeAssert.equal(confirmed.files.filter(({ runner }) => runner === "vitest").length, 3);
  });

  NodeTest.test("vitest runs only the project that this tool cannot run", async (t) => {
    const plugin = `export default () => ({ name: "changes-code", transform: () => null });`;
    const root = createVitestProject(t, {
      "vitest.config.ts": `export default { test: { projects: ["packages/*"] } };`,
      "packages/a/a.test.ts": `import { it } from "vitest"; it("a", () => {});`,
      "packages/b/plugin.mjs": plugin,
      "packages/b/vitest.config.ts": `
        import plugin from "./plugin.mjs";
        export default { plugins: [plugin()] };
      `,
      "packages/b/b.test.ts": `import { it } from "vitest"; it("b", () => {});`,
    });
    const report = await run(root, { confirm: true });
    const runners = report.files.map(({ file, runner }) => `${file}: ${runner}`);
    NodeAssert.deepEqual(runners, ["packages/a/a.test.ts: ffci", "packages/b/b.test.ts: vitest"]);
    NodeAssert.ok(report.ok);
    NodeAssert.match(report.vitestProjects.join(), /^b: .*changes-code/);
    await NodeAssert.rejects(run(root), /changes-code/);
  });

  NodeTest.test("a project that does not compile does not stop the others", async (t) => {
    const root = createVitestProject(t, {
      "vitest.config.ts": `export default { test: { projects: ["packages/*"] } };`,
      "packages/a/a.test.ts": `import { it } from "vitest"; it("a", () => {});`,
      "packages/b/b.test.ts": `import { it } from "vitest"; it("b", () => { this is not code });`,
    });
    const report = await run(root, { confirm: true });
    NodeAssert.deepEqual([report.ok, report.counts.passed], [false, 1]);
    NodeAssert.match(report.vitestProjects.join(), /^b: cannot compile/);
    NodeAssert.match(String(report.files[1]?.error), /./);
  });

  NodeTest.test("a config may use a package that is an ES module", async (t) => {
    const root = createVitestProject(t, {
      "vitest.config.ts": `
        import { createRequire } from "node:module";
        import settings from "settings";
        const require = createRequire(import.meta.url);
        export default { test: { env: { FROM: settings(), DIR: __dirname, B: typeof require } } };
      `,
      "a.test.ts": `
        import { expect, it } from "vitest";
        it("reads", () => expect([process.env.FROM, process.env.B]).toEqual(["esm", "function"]));
      `,
    });
    const directory = NodePath.join(root, "node_modules/settings");
    NodeFS.mkdirSync(directory);
    NodeFS.writeFileSync(
      NodePath.join(directory, "package.json"),
      `{ "type": "module", "main": "i.js" }`,
    );
    NodeFS.writeFileSync(
      NodePath.join(directory, "i.js"),
      `export default () => "esm"; export const a = 1;`,
    );
    NodeAssert.equal((await run(root)).counts.passed, 1);
  });

  NodeTest.test("a project that does not exist is an error", async (t) => {
    const missing = `export default { test: { projects: ["packages/none"] } };`;
    const root = createVitestProject(t, { "vitest.config.ts": missing });
    await NodeAssert.rejects(run(root), /names packages\/none, which does not exist/);
  });
});
