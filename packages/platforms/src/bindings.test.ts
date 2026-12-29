import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { runTests } from "#runner/runTests";
import { createProject, createWorkerdProject, needsLibraries } from "#testkit/project";

const run = (root: string) => runTests({ root, confirm: false, workers: 2 });

const failedFiles = ({ files }: Awaited<ReturnType<typeof run>>) =>
  files
    .filter(({ error, tests }) => error ?? tests.some(({ status }) => status === "failed"))
    .map(({ file, error }) => `${file}: ${error}`);

NodeTest.test("the bindings answer as the real runtime does", needsLibraries, async (t) => {
  const report = await run(createWorkerdProject(t));
  NodeAssert.deepEqual(failedFiles(report), []);
  NodeAssert.equal(report.files.length, 7);
});

NodeTest.test("one wrong answer turns the comparison red", needsLibraries, async (t) => {
  const root = createWorkerdProject(t);
  const file = NodePath.join(root, "answers.json");
  const answers = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  answers.kv["get missing"] = "a value";
  NodeFS.writeFileSync(file, JSON.stringify(answers));
  const failed = failedFiles(await run(root));
  NodeAssert.equal(failed.length, 1);
  NodeAssert.match(failed[0] ?? "", /^test\/kv\.spec\.ts/);
});

const OBJECT = `
  import { DurableObject } from "cloudflare:workers";
  export const count = () => 0;
  export class Room extends DurableObject {
    calls = 0;
    async enter() {
      const seen = this.calls;
      await new Promise((resolve) => setTimeout(resolve, 10));
      this.calls = seen + 1;
      return this.calls;
    }
    async remember(value) { await this.ctx.storage.put("value", value); }
    async recall() { return [this.calls, await this.ctx.storage.get("value")]; }
    async alarm() {
      const tries = ((await this.ctx.storage.get("tries")) ?? 0) + 1;
      await this.ctx.storage.put("tries", tries);
      if (tries < 3) throw new Error("alarm " + tries);
    }
  }
  export default { fetch: () => new Response("ok") };
`;

NodeTest.test("the options of miniflare give bindings too", needsLibraries, async (t) => {
  const spec = `
    it("has them", async () => {
      expect(Object.keys(env).sort()).toEqual(["JOBS", "KV", "OTHER", "ROOM", "later"]);
      expect(await env.ROOM.getByName("a").enter()).toBe(1);
      const result = env.ROOM.getByName("a").recall();
      await expect(result).resolves.toEqual([1, undefined]);
    });
    it("lets another event in while an object waits for a timer", async () => {
      const room = env.ROOM.getByName("b");
      expect(await Promise.all([room.enter(), room.enter()])).toEqual([1, 1]);
    });
    describe("an instance ends between tests, and its data stays", () => {
      beforeAll(async () => {
        await env.ROOM.getByName("c").enter();
        await env.ROOM.getByName("c").remember("kept");
      });
      it("one", async () => expect(await env.ROOM.getByName("c").recall()).toEqual([0, "kept"]));
    });
    it("tries a failed alarm again", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { runInDurableObject } = await import("cloudflare:test");
      const room = env.ROOM.getByName("d");
      await runInDurableObject(room, (_, state) => state.storage.setAlarm(Date.now() + 1000));
      const tries = () => runInDurableObject(room, (_, state) => state.storage.get("tries"));
      await vi.waitUntil(async () => (await tries()) === 3, { timeout: 20000 });
    }, 30000);
  `;
  const config = `
    import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";
    export default defineWorkersConfig({
      test: { include: ["test/**/*.spec.ts"], poolOptions: { workers: {
        main: "./src/index.ts",
        miniflare: {
          kvNamespaces: ["KV", "OTHER"],
          queueProducers: { JOBS: "jobs", later: { queueName: "jobs", deliveryDelay: 5 } },
          queueConsumers: ["jobs"],
          durableObjects: { ROOM: { className: "Room", useSQLite: true } },
        },
      } } },
    });
  `;
  const root = createProject(
    t,
    { a: spec },
    { "src/index.ts": OBJECT, "vitest.config.mts": config },
  );
  const report = await run(root);
  NodeAssert.deepEqual(failedFiles(report), [], JSON.stringify(report.files[0]?.tests, null, 1));
  NodeAssert.equal(report.counts.passed, 4);
});

NodeTest.test("a class in another Worker stops the run", needsLibraries, async (t) => {
  const wrangler = {
    main: "src/index.ts",
    durable_objects: { bindings: [{ name: "X", class_name: "Y", script_name: "other" }] },
  };
  const root = createProject(
    t,
    { a: `it("a", () => {});` },
    { "wrangler.jsonc": JSON.stringify(wrangler) },
  );
  await NodeAssert.rejects(run(root), /cannot simulate X: its class is in another Worker/);
});
