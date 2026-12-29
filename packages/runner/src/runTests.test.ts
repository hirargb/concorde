import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { TOOL_VERSION } from "#shared/toolVersion";
import { createProject, FIRST_SPEC_LINE, needsLibraries } from "#testkit/project";

import { mergeShards } from "./mergeShards.ts";
import { type RunOptions, type RunReport, runTests } from "./runTests.ts";

const run = (root: string, options: Partial<RunOptions> = {}) =>
  runTests({ root, workers: 2, confirm: false, ...options });

const statuses = ({ files }: RunReport) =>
  Object.fromEntries(files.flatMap(({ tests }) => tests.map(({ name, status }) => [name, status])));

function assertAllPassed(report: RunReport, count: number) {
  NodeAssert.equal(report.ok, true, JSON.stringify(report.files, null, 2));
  NodeAssert.equal(report.counts.passed, count);
}

NodeTest.describe("behaviour that the tests rely on", needsLibraries, () => {
  NodeTest.test("storage is isolated, and SELF reaches the Worker", async (t) => {
    const root = createProject(t, {
      storage: `
        describe("suite", () => {
          beforeAll(async () => { await env.DB.prepare("CREATE TABLE t (x)").run(); });
          it("writes", async () => {
            await env.DB.prepare("INSERT INTO t VALUES (?)").bind(1).run();
          });
          it("is undone", async () => {
            expect((await env.DB.prepare("SELECT * FROM t").all()).results).toHaveLength(0);
          });
        });
        it("serves", async () => {
          expect(await (await SELF.fetch("https://x.test/")).text()).toBe("https://a.test//x");
        });
      `,
    });
    assertAllPassed(await run(root), 3);
  });

  NodeTest.test("each file has its own module state", async (t) => {
    const spec = `it("counts from one", () => { expect(count()).toBe(1); });`;
    const root = createProject(t, { a: spec, b: spec });
    assertAllPassed(await run(root, { workers: 1 }), 2);
  });

  NodeTest.test("a bundled app can use the modules of Node", async (t) => {
    const root = createProject(t, {
      node: `
        import { createHash } from "node:crypto";
        it("hashes", () => {
          expect(createHash("md5").update("").digest("hex")).toMatch(/^d41d8cd9/);
        });
      `,
    });
    assertAllPassed(await run(root), 1);
  });

  NodeTest.test("time jumps, keeps its order, and never overtakes work", async (t) => {
    const root = createProject(t, {
      time: `
        const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        it("sleeps without waiting, in order", async () => {
          const start = Date.now();
          const seen: number[] = [];
          setTimeout(() => seen.push(2), 200);
          await sleep(100);
          seen.push(1);
          await sleep(60_000);
          expect(seen).toEqual([1, 2]);
          expect(Date.now() - start).toBeGreaterThanOrEqual(60_000);
        });
        it("lets slow native work win against a timer", async () => {
          const work = async () => {
            for (let i = 0; i < 5; i++) await crypto.subtle.digest("SHA-512", new Uint8Array(4e6));
            return "work";
          };
          expect(await Promise.race([work(), sleep(5_000).then(() => "timer")])).toBe("work");
        });
        it("waits for waitUntil", async () => {
          const context = createExecutionContext();
          let done = false;
          context.waitUntil(sleep(3_500).then(() => { done = true; }));
          await waitOnExecutionContext(context);
          expect(done).toBe(true);
        });
        it("gives two writes different times", async () => {
          await env.DB.prepare("CREATE TABLE w (at)").run();
          const times = new Set<number>();
          for (let i = 0; i < 50; i++) {
            times.add(Date.now());
            await env.DB.prepare("INSERT INTO w VALUES (?)").bind(i).run();
          }
          expect(times.size).toBe(50);
        });
        it("fakes the date", () => {
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(5);
          expect(new Date().getTime()).toBe(5);
          expect(new Date()).toBeInstanceOf(Date);
          vi.useRealTimers();
          expect(Date.now()).toBeGreaterThan(5);
        });
      `,
    });
    assertAllPassed(await run(root), 5);
  });

  NodeTest.test("only, skip and each select and name the tests as vitest does", async (t) => {
    const root = createProject(t, {
      each: `it.each([[1, 2], [2, 3]])("adds %i", (a, b) => { expect(a + 1).toBe(b); });`,
      only: `
        it("other", () => { throw new Error("must not run"); });
        describe.skip("off", () => { it("inside", () => {}); });
        it.only("chosen", () => {});
      `,
    });
    NodeAssert.deepEqual(statuses(await run(root)), {
      "adds 1": "passed",
      "adds 2": "passed",
      other: "skipped",
      "off inside": "skipped",
      chosen: "passed",
    });
  });
});

NodeTest.test("hooks and cleanups run in the order of vitest", needsLibraries, async (t) => {
  const root = createProject(t, {
    order: `
      import { onTestFailed, onTestFinished } from "vitest";
      const seen: string[] = [];
      beforeEach(() => { seen.push("before 1"); return () => { seen.push("undo 1"); }; });
      beforeEach(() => { seen.push("before 2"); });
      afterEach(() => { seen.push("after 1"); });
      afterEach(() => { seen.push("after 2"); });
      it("fails", () => {
        onTestFinished(() => { seen.push("finished"); });
        onTestFailed(() => { seen.push("failed"); });
        throw new Error("on purpose");
      });
      it("reports", () => { throw new Error(seen.join(", ")); });
    `,
  });
  const [file] = (await run(root)).files;
  const order =
    "before 1, before 2, after 2, after 1, undo 1, finished, failed, before 1, before 2";
  NodeAssert.ok(
    file?.tests[1]?.detail?.includes(`Error: ${order}\n`),
    file?.tests[1]?.detail ?? "",
  );
});

NodeTest.test(
  "a test runs again after a failure only when that is allowed",
  needsLibraries,
  async (t) => {
    const failsTwice = (name: string, options: string) =>
      `let ${name} = 0; it("${name}", ${options} async () => {
      await env.DB.prepare("CREATE TABLE t (x)").run();
      if (++${name} < 3) throw new Error("not yet");
    });`;
    const root = createProject(t, {
      own: failsTwice("two", "{ retry: 2 },") + failsTwice("one", "{ retry: 1 },"),
      suite: `describe("suite", { retry: 2 }, () => { ${failsTwice("inherits", "")} });`,
      none: failsTwice("none", ""),
    });
    const retriesOf = ({ files }: RunReport) =>
      Object.fromEntries(
        files.flatMap(({ tests }) =>
          tests.map(({ name, status, retries = 0 }) => [name, `${status} ${retries}`]),
        ),
      );
    NodeAssert.deepEqual(retriesOf(await run(root)), {
      two: "passed 2",
      one: "failed 1",
      "suite inherits": "passed 2",
      none: "failed 0",
    });
    // The option of the run is for the tests that do not have their own.
    NodeAssert.equal(retriesOf(await run(root, { retry: 2 }))["none"], "passed 2");
  },
);

NodeTest.describe("one run on several machines", needsLibraries, () => {
  const specs = Object.fromEntries(
    ["a", "b", "c", "d", "e"].map((name, i) => [
      name,
      `it("x", () => {}); // ${"-".repeat(i * 9)}`,
    ]),
  );
  const runParts = async (root: string, count: number) => {
    const reports: RunReport[] = [];
    for (let index = 1; index <= count; index++) {
      // As in the real use, the report travels as JSON.
      const report = await run(root, { shard: { index, count } });
      reports.push(JSON.parse(JSON.stringify(report)));
    }
    return reports;
  };

  NodeTest.test("the parts together are the whole run", async (t) => {
    const root = createProject(t, specs);
    const parts = await runParts(root, 3);
    NodeAssert.deepEqual(parts.map(({ files }) => files.length).sort(), [1, 2, 2]);
    const merged = mergeShards(parts);
    NodeAssert.deepEqual([merged.ok, merged.counts.passed], [true, 5]);
    const more = await runParts(root, 7);
    NodeAssert.equal(mergeShards(more).counts.passed, 5, "a part may be empty");
  });

  NodeTest.test("a failure in one part turns the merge red", async (t) => {
    const root = createProject(t, { ...specs, c: `it("x", () => expect(1).toBe(2));` });
    NodeAssert.equal(mergeShards(await runParts(root, 2)).ok, false);
  });

  NodeTest.test("a set that is not complete is refused", async (t) => {
    const parts = await runParts(createProject(t, specs), 3);
    const [first, second, third] = parts;
    NodeAssert.ok(first && second && third);
    NodeAssert.throws(() => mergeShards([]), /no report/);
    NodeAssert.throws(() => mergeShards([first, second]), /part 3 of 3 is there 0 times/);
    NodeAssert.throws(() => mergeShards([first, second, second]), /part 2 of 3 is there 2 times/);
    const otherCode = { ...third, allFiles: [...third.allFiles, "test/new.spec.ts"] };
    NodeAssert.throws(() => mergeShards([first, second, otherCode]), /the same test files/);
    const lost = { ...third, files: third.files.slice(1) };
    NodeAssert.throws(() => mergeShards([first, second, lost]), /did not run exactly once: test/);
  });
});

NodeTest.describe("faults that must turn the run red", needsLibraries, () => {
  NodeTest.test("a failure in a test, a hook or the background", async (t) => {
    const root = createProject(t, {
      wrong: `it("wrong value", () => { expect(1).toBe(2); });
        it("still runs", () => {});`,
      hang: `it("hangs", () => new Promise(() => {}));`,
      network: `it("uses the network", async () => { await fetch("https://example.com"); });`,
      hook: `describe("hook", () => {
        beforeAll(() => { throw new Error("no setup"); });
        it("never ran", () => {});
      });`,
      background: `it("background error", async () => {
        const context = createExecutionContext();
        context.waitUntil(Promise.reject(new Error("late")));
        await waitOnExecutionContext(context);
      });`,
      api: `it("unknown api", () => { (vi as any).advanceTimersByTime(1); });`,
    });
    const report = await run(root);
    NodeAssert.equal(report.ok, false);
    NodeAssert.deepEqual(statuses(report), {
      "wrong value": "failed",
      "still runs": "passed",
      hangs: "failed",
      "uses the network": "failed",
      "hook never ran": "skipped",
      "background error": "failed",
      "unknown api": "failed",
    });
    const hook = report.files.find(({ file }) => file === "test/hook.spec.ts");
    NodeAssert.match(hook?.error ?? "", /beforeAll: Error: no setup/);
    const network = report.files.find(({ file }) => file === "test/network.spec.ts");
    NodeAssert.match(network?.tests[0]?.detail ?? "", /network is blocked in tests/);
    const wrong = report.files.find(({ file }) => file === "test/wrong.spec.ts");
    const position = new RegExp(`test/wrong\\.spec\\.ts:${FIRST_SPEC_LINE}:`);
    NodeAssert.match(wrong?.tests[0]?.detail ?? "", position);
  });

  const BROKEN_FILES = [
    { name: "a file without tests", spec: "", error: null },
    { name: "a file that throws on load", spec: `throw new Error("load");`, error: /load/ },
    {
      name: "a worker that stops",
      spec: `it("stops", () => { (globalThis as any).process.exit(0); });`,
      error: /worker stopped/,
    },
    {
      name: "a rejection that nobody handles",
      spec: `it("looks fine", () => { void Promise.reject(new Error("loose")); });`,
      error: /unhandled: Error: loose/,
    },
    {
      name: "an endless loop",
      spec: `it("spins", () => { for (;;); });`,
      error: /endless loop/,
    },
  ];
  for (const { name, spec, error } of BROKEN_FILES) {
    NodeTest.test(`${name}, and the other files still run`, async (t) => {
      const root = createProject(t, { bad: spec, good: `it("fine", () => {});` });
      const report = await run(root, { fileTimeoutMs: 1_500 });
      const [bad, good] = report.files;
      NodeAssert.equal(report.ok, false);
      if (error) NodeAssert.match(bad?.error ?? "", error);
      NodeAssert.equal(good?.tests[0]?.status, "passed");
    });
  }

  NodeTest.test("a binding that is not supported", async (t) => {
    const wrangler = `{ "main": "src/index.ts", "hyperdrive": [{ "binding": "K" }] }`;
    const root = createProject(t, { a: `it("a", () => {});` }, { "wrangler.jsonc": wrangler });
    await NodeAssert.rejects(run(root), /cannot simulate.*hyperdrive/);
  });
});

NodeTest.test(
  "a deferred test is never reported as passed, and its name must exist",
  needsLibraries,
  async (t) => {
    const root = createProject(t, { a: `it("zone", () => { expect(1).toBe(2); });` });
    const defer = (name: string) => {
      const workerdOnly = [{ file: "test/a.spec.ts", test: name, reason: "time zones" }];
      NodeFS.writeFileSync(NodePath.join(root, "ffci.json"), JSON.stringify({ workerdOnly }));
    };
    defer("zone");
    const report = await run(root);
    NodeAssert.equal(report.ok, true);
    NodeAssert.deepEqual(report.counts, { passed: 0, failed: 0, skipped: 0, deferred: 1 });
    defer("gone");
    await NodeAssert.rejects(run(root), /no such test/);
  },
);

NodeTest.test(
  "a cache file that is broken, old or wrong never changes a result",
  needsLibraries,
  async (t) => {
    const root = createProject(t, {
      a: `it("has an empty table", async () => {
      await env.DB.prepare("CREATE TABLE t (x)").run();
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM t").first("n")).toBe(0);
    });`,
    });
    const cache = NodePath.join(root, "cache");
    NodeFS.mkdirSync(cache);
    const plans = [
      "",
      "null",
      `{ "files": {}, "paths": [{ "id": "x" }] }`,
      `{ "version": "${TOOL_VERSION}", "durationsMs": {}, "statementPaths": [{ "id": "x" }], "vitestFiles": {} }`,
      `{ "version": "${TOOL_VERSION}", "durationsMs": { "test/a.spec.ts": null }, "statementPaths": [["NOT SQL", "CREATE TABLE t (x, y)"]], "vitestFiles": {} }`,
    ];
    for (const plan of plans) {
      NodeFS.writeFileSync(NodePath.join(cache, "plan.json"), plan);
      assertAllPassed(await run(root, { cache }), 1);
    }
  },
);
