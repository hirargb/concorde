import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { createTempDirectory } from "#testkit/project";

import { runPipeline } from "./pipeline.ts";

function createPipeline(t: NodeTest.TestContext, settings: object) {
  const root = createTempDirectory(t);
  NodeFS.writeFileSync(NodePath.join(root, "ffci.json"), JSON.stringify(settings));
  return root;
}

NodeTest.test("steps run at the same time", async (t) => {
  // Each step waits for a file that the other one makes, so in sequence they would never end.
  const meet = (mine: string, other: string) =>
    `touch ${mine}; for i in $(seq 100); do [ -f ${other} ] && exit 0; sleep 0.05; done; exit 1`;
  const root = createPipeline(t, {
    steps: [
      { name: "a", run: meet("a", "b") },
      { name: "b", run: meet("b", "a") },
    ],
  });
  NodeAssert.equal((await runPipeline(root)).ok, true);
});

NodeTest.test("one failed step fails the run and keeps its output", async (t) => {
  const root = createPipeline(t, {
    steps: [
      { name: "good", run: "true" },
      { name: "bad", run: "echo why; exit 3" },
    ],
  });
  const { ok, steps } = await runPipeline(root);
  NodeAssert.equal(ok, false);
  NodeAssert.deepEqual(
    steps.map(({ name, status, output }) => ({ name, status, output })),
    [
      { name: "good", status: "passed", output: "" },
      { name: "bad", status: "failed", output: "why\n" },
    ],
  );
});

NodeTest.test("a setup step runs again only after its files change or it failed", async (t) => {
  const root = createPipeline(t, {
    before: [{ name: "install", when: ["lock"], run: "test -f allowed" }],
    steps: [{ name: "step", run: "touch reached" }],
  });
  const lock = NodePath.join(root, "lock");
  const setupStatus = async () => (await runPipeline(root)).steps[0]?.status;
  NodeFS.writeFileSync(lock, "1");
  NodeAssert.equal(await setupStatus(), "failed");
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(root, "reached")), false);
  NodeFS.writeFileSync(NodePath.join(root, "allowed"), "");
  NodeAssert.equal(await setupStatus(), "passed");
  NodeAssert.equal(await setupStatus(), "unchanged");
  NodeFS.writeFileSync(lock, "2");
  NodeAssert.equal(await setupStatus(), "passed");
});

NodeTest.test("settings that would run nothing are an error", async (t) => {
  await NodeAssert.rejects(runPipeline(createPipeline(t, {})), /no steps/);
  const typo = { steps: [{ name: "a", rum: "true" }] };
  await NodeAssert.rejects(runPipeline(createPipeline(t, typo)), /"run" is missing/);
});

NodeTest.test("a step with paths runs again only when one of its files changes", async (t) => {
  const root = createPipeline(t, {
    steps: [
      { name: "check", paths: ["src/**", "ffci.json"], run: "echo run >> count; test ! -f broken" },
      { name: "always", run: "true" },
    ],
  });
  NodeFS.mkdirSync(NodePath.join(root, "src"));
  const source = NodePath.join(root, "src/a.ts");
  NodeFS.writeFileSync(source, "1");
  const statuses = async (all = false) =>
    (await runPipeline(root, { all })).steps.map(({ status }) => status);
  // Without git, the files of the project are not known, so the step always runs.
  NodeAssert.deepEqual(await statuses(), ["passed", "passed"]);
  NodeAssert.deepEqual(await statuses(), ["passed", "passed"]);

  NodeChildProcess.execFileSync("git", ["init", "-q", root]);
  NodeAssert.deepEqual(await statuses(), ["passed", "passed"]);
  NodeAssert.deepEqual(await statuses(), ["unchanged", "passed"]);
  NodeAssert.deepEqual(await statuses(true), ["passed", "passed"]);
  NodeFS.writeFileSync(NodePath.join(root, "other"), "not in the paths");
  NodeAssert.deepEqual(await statuses(), ["unchanged", "passed"]);

  NodeFS.writeFileSync(source, "2");
  NodeFS.writeFileSync(NodePath.join(root, "broken"), "");
  NodeAssert.deepEqual(await statuses(), ["failed", "passed"]);
  NodeAssert.deepEqual(await statuses(), ["failed", "passed"], "a failure is never kept");
  NodeFS.writeFileSync(source, "1");
  NodeAssert.deepEqual(await statuses(), ["unchanged", "passed"], "an older pass still counts");
});

NodeTest.test("a pattern without files is an error", async (t) => {
  const root = createPipeline(t, { steps: [{ name: "a", paths: ["scr/**"], run: "true" }] });
  NodeChildProcess.execFileSync("git", ["init", "-q", root]);
  await NodeAssert.rejects(runPipeline(root), /step "a": no file for scr/);
});

NodeTest.test("the processor time of a step is measured, and its exit code is kept", async (t) => {
  const busy = `node -e "const end = Date.now() + 300; while (Date.now() < end);"`;
  const root = createPipeline(t, {
    steps: [
      { name: "busy", run: busy },
      { name: "exits", run: "echo text; exit 4" },
    ],
  });
  const [first, second] = (await runPipeline(root)).steps;
  NodeAssert.ok(Number(first?.cpuMs) >= 100, `${first?.cpuMs}`);
  NodeAssert.deepEqual([second?.status, second?.output], ["failed", "text\n"]);
});

NodeTest.test("the shell never runs a part of a folder name or an argument", async (t) => {
  const root = NodePath.join(createTempDirectory(t), `it's "a" $(touch injected) ; touch injected`);
  NodeFS.mkdirSync(root);
  const settings = { steps: [{ name: "tests", tests: true }] };
  NodeFS.writeFileSync(NodePath.join(root, "ffci.json"), JSON.stringify(settings));
  const argument = "--$(touch injected)`touch injected`;touch injected";
  const [step] = (await runPipeline(root, { testArguments: [argument] })).steps;
  NodeAssert.ok(step?.output.includes(argument), step?.output);
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(root, "injected")), false);
});

NodeTest.test("a file that git knows but that is gone counts as a change", async (t) => {
  const root = createPipeline(t, { steps: [{ name: "a", paths: ["*.txt"], run: "true" }] });
  const file = NodePath.join(root, "a.txt");
  NodeFS.writeFileSync(file, "1");
  NodeChildProcess.execFileSync("git", ["init", "-q", root]);
  NodeChildProcess.execFileSync("git", ["-C", root, "add", "a.txt"]);
  const status = async () => (await runPipeline(root)).steps[0]?.status;
  NodeAssert.deepEqual([await status(), await status()], ["passed", "unchanged"]);
  NodeFS.rmSync(file);
  NodeAssert.deepEqual([await status(), await status()], ["passed", "unchanged"]);
});
