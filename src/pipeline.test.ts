import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";

import { createTempDirectory } from "../testkit/project.ts";
import { runPipeline } from "./pipeline.ts";

function createPipeline(t: TestContext, settings: object) {
  const root = createTempDirectory(t);
  fs.writeFileSync(path.join(root, "ffci.json"), JSON.stringify(settings));
  return root;
}

test("steps run at the same time", async (t) => {
  // Each step waits for a file that the other one makes, so in sequence they would never end.
  const meet = (mine: string, other: string) =>
    `touch ${mine}; for i in $(seq 100); do [ -f ${other} ] && exit 0; sleep 0.05; done; exit 1`;
  const root = createPipeline(t, {
    steps: [
      { name: "a", run: meet("a", "b") },
      { name: "b", run: meet("b", "a") },
    ],
  });
  assert.equal((await runPipeline(root)).ok, true);
});

test("one failed step fails the run and keeps its output", async (t) => {
  const root = createPipeline(t, {
    steps: [
      { name: "good", run: "true" },
      { name: "bad", run: "echo why; exit 3" },
    ],
  });
  const { ok, steps } = await runPipeline(root);
  assert.equal(ok, false);
  assert.deepEqual(
    steps.map(({ name, status, output }) => ({ name, status, output })),
    [
      { name: "good", status: "passed", output: "" },
      { name: "bad", status: "failed", output: "why\n" },
    ],
  );
});

test("a setup step runs again only after its files change or it failed", async (t) => {
  const root = createPipeline(t, {
    before: [{ name: "install", when: ["lock"], run: "test -f allowed" }],
    steps: [{ name: "step", run: "touch reached" }],
  });
  const lock = path.join(root, "lock");
  const setupStatus = async () => (await runPipeline(root)).steps[0]?.status;
  fs.writeFileSync(lock, "1");
  assert.equal(await setupStatus(), "failed");
  assert.equal(fs.existsSync(path.join(root, "reached")), false);
  fs.writeFileSync(path.join(root, "allowed"), "");
  assert.equal(await setupStatus(), "passed");
  assert.equal(await setupStatus(), "unchanged");
  fs.writeFileSync(lock, "2");
  assert.equal(await setupStatus(), "passed");
});

test("settings that would run nothing are an error", async (t) => {
  await assert.rejects(runPipeline(createPipeline(t, {})), /no steps/);
  const typo = { steps: [{ name: "a", rum: "true" }] };
  await assert.rejects(runPipeline(createPipeline(t, typo)), /"run" is missing/);
});

test("a step with paths runs again only when one of its files changes", async (t) => {
  const root = createPipeline(t, {
    steps: [
      { name: "check", paths: ["src/**", "ffci.json"], run: "echo run >> count; test ! -f broken" },
      { name: "always", run: "true" },
    ],
  });
  fs.mkdirSync(path.join(root, "src"));
  const source = path.join(root, "src/a.ts");
  fs.writeFileSync(source, "1");
  const statuses = async (all = false) =>
    (await runPipeline(root, { all })).steps.map(({ status }) => status);
  // Without git, the files of the project are not known, so the step always runs.
  assert.deepEqual(await statuses(), ["passed", "passed"]);
  assert.deepEqual(await statuses(), ["passed", "passed"]);

  execFileSync("git", ["init", "-q", root]);
  assert.deepEqual(await statuses(), ["passed", "passed"]);
  assert.deepEqual(await statuses(), ["unchanged", "passed"]);
  assert.deepEqual(await statuses(true), ["passed", "passed"]);
  fs.writeFileSync(path.join(root, "other"), "not in the paths");
  assert.deepEqual(await statuses(), ["unchanged", "passed"]);

  fs.writeFileSync(source, "2");
  fs.writeFileSync(path.join(root, "broken"), "");
  assert.deepEqual(await statuses(), ["failed", "passed"]);
  assert.deepEqual(await statuses(), ["failed", "passed"], "a failure is never kept");
  fs.writeFileSync(source, "1");
  assert.deepEqual(await statuses(), ["unchanged", "passed"], "an older pass still counts");
});

test("a pattern without files is an error", async (t) => {
  const root = createPipeline(t, { steps: [{ name: "a", paths: ["scr/**"], run: "true" }] });
  execFileSync("git", ["init", "-q", root]);
  await assert.rejects(runPipeline(root), /step "a": no file for scr/);
});

test("the processor time of a step is measured, and its exit code is kept", async (t) => {
  const busy = `node -e "const end = Date.now() + 300; while (Date.now() < end);"`;
  const root = createPipeline(t, {
    steps: [
      { name: "busy", run: busy },
      { name: "exits", run: "echo text; exit 4" },
    ],
  });
  const [first, second] = (await runPipeline(root)).steps;
  assert.ok(Number(first?.cpuMs) >= 100, `${first?.cpuMs}`);
  assert.deepEqual([second?.status, second?.output], ["failed", "text\n"]);
});
