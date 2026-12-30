import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import type { FileResult, TestResult } from "#shared/results";
import { createTempDirectory } from "#testkit/project";

import { listFiles, readCodeVersion } from "./git.ts";
import { formatAnnotations, readTypeScriptErrors, toAnnotations } from "./github.ts";
import {
  addToHistory,
  findFlakyTests,
  type PipelineEntry,
  readHistory,
  type TestRunEntry,
} from "./history.ts";
import { holdJob } from "./hold.ts";
import { saveLogs, searchLogs } from "./logs.ts";
import { messageFor, sendToSlack } from "./slack.ts";
import { formatResult } from "./terminal.ts";

const code = (id: string, branch = "main") => ({ id, branch, commit: `${id}00000000` });

const testRun = (id: string, failed: readonly string[], more: Partial<TestRunEntry> = {}) => ({
  kind: "tests" as const,
  at: "2026-12-30T10:00:00.000Z",
  code: code(id),
  ok: failed.length === 0,
  durationMs: 1,
  passed: 1,
  files: { "a.test.ts": 1 },
  failed,
  retried: [],
  ...more,
});

const pipelineRun = (ok: boolean, branch: string): PipelineEntry => ({
  kind: "steps",
  at: "2026-12-30T10:00:00.000Z",
  code: code("c", branch),
  ok,
  durationMs: 1,
  steps: [{ name: "types", status: ok ? "passed" : "failed", durationMs: 1, cpuMs: null }],
});

NodeTest.test("a test is flaky only when the same code gave two results", () => {
  const name = "a.test.ts > waits";
  const names = (...entries: TestRunEntry[]) => findFlakyTests(entries).map((test) => test.name);
  NodeAssert.deepEqual(names(testRun("1", [name]), testRun("1", [])), [name]);
  NodeAssert.deepEqual(names(testRun("1", [name]), testRun("2", [])), [], "the code changed");
  NodeAssert.deepEqual(names(testRun("1", [name]), testRun("1", [name])), [], "it always fails");
  const didNotRun = testRun("1", [], { files: { "b.test.ts": 1 } });
  NodeAssert.deepEqual(names(testRun("1", [name]), didNotRun), [], "the file did not run again");
  NodeAssert.deepEqual(names(testRun("1", [], { retried: [name] })), [name]);
});

NodeTest.test("the history keeps what was added, and leaves out a broken line", (t) => {
  const cache = NodePath.join(createTempDirectory(t), "cache");
  NodeAssert.deepEqual(readHistory(cache), []);
  addToHistory(cache, testRun("1", []));
  NodeFS.appendFileSync(NodePath.join(cache, "history.jsonl"), `{ "kind": "te\n null\n`);
  addToHistory(cache, pipelineRun(true, "main"));
  NodeAssert.deepEqual(
    readHistory(cache).map(({ kind }) => kind),
    ["tests", "steps"],
  );
});

NodeTest.test(
  "the version of the code changes with every file that git does not ignore",
  async (t) => {
    const root = createTempDirectory(t);
    NodeAssert.equal(await readCodeVersion(root), null);
    const git = (...args: string[]) =>
      NodeChildProcess.execFileSync("git", [
        "-C",
        root,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t.test",
        ...args,
      ]);
    git("init", "-q");
    NodeFS.writeFileSync(NodePath.join(root, ".gitignore"), "ignored\n");
    NodeFS.writeFileSync(NodePath.join(root, "a"), "1");
    git("add", ".");
    git("commit", "-q", "-m", "x");
    const id = async () => (await readCodeVersion(root))?.id;
    const clean = await id();
    NodeAssert.ok(clean);
    NodeFS.writeFileSync(NodePath.join(root, "ignored"), "1");
    NodeAssert.equal(await id(), clean);
    NodeFS.writeFileSync(NodePath.join(root, "new"), "1");
    const withNew = await id();
    NodeAssert.notEqual(withNew, clean);
    NodeFS.writeFileSync(NodePath.join(root, "new"), "2");
    NodeAssert.notEqual(await id(), withNew);
    NodeAssert.deepEqual(await listFiles(root), [".gitignore", "a", "new"]);
  },
);

const failedTest = (name: string, detail: string): TestResult => ({
  name,
  status: "failed",
  durationMs: 1,
  detail,
});
const file = (more: Partial<FileResult>): FileResult => ({
  file: "test/a.test.ts",
  runner: "ffci",
  tests: [],
  error: null,
  durationMs: 1,
  console: [],
  ...more,
});

NodeTest.test("the last line names deferred tests only when there are some", () => {
  const counts = { passed: 2, failed: 0, skipped: 1, deferred: 0 };
  const report = {
    ok: true,
    shard: null,
    files: [],
    allFiles: [],
    buildMs: 360,
    totalMs: 400,
    counts,
  };
  NodeAssert.equal(
    formatResult(report),
    "PASS 0 files, 2 passed, 0 failed, 1 skipped. build 0.36s, total 0.40s",
  );
  NodeAssert.match(
    formatResult({ ...report, counts: { ...counts, deferred: 3 } }),
    /1 skipped, 3 deferred to workerd\. build/,
  );
});

NodeTest.test("GitHub gets the file and the line, and no text can add a command", () => {
  const detail = "Error: 50%\n    at test/a.test.ts:12:5\n::error::fake";
  const annotations = toAnnotations({
    files: [file({ tests: [failedTest("a: b, c", detail)] }), file({ error: "no tests" })],
  });
  NodeAssert.deepEqual(
    annotations.map(({ line }) => line),
    [12, null],
  );
  const [first, second, ...more] = formatAnnotations(annotations);
  NodeAssert.equal(
    first,
    "::error file=test/a.test.ts,line=12,title=a%3A b%2C c::" +
      "Error: 50%25%0A    at test/a.test.ts:12:5%0A::error::fake",
  );
  NodeAssert.equal(second, "::error file=test/a.test.ts,title=the test file failed::no tests");
  NodeAssert.deepEqual(more, []);
});

NodeTest.test("the errors of the TypeScript compiler are read in both of its formats", () => {
  const output = [
    "src/a.ts(3,7): error TS2322: Type 'x'.",
    "src/b.ts:4:1 - error TS1005: ';' expected.",
    "Found 2 errors.",
  ].join("\n");
  NodeAssert.deepEqual(
    readTypeScriptErrors(output).map(({ file, line, message }) => [file, line, message]),
    [
      ["src/a.ts", 3, "TS2322: Type 'x'."],
      ["src/b.ts", 4, "TS1005: ';' expected."],
    ],
  );
});

NodeTest.test("Slack hears about a failure and the first pass after it, on the same branch", () => {
  const [failed, passed] = [pipelineRun(false, "main"), pipelineRun(true, "main")];
  NodeAssert.match(messageFor("app", failed, []) ?? "", /^app, main c00000000: CI failed: types/);
  NodeAssert.match(messageFor("app", passed, [failed]) ?? "", /passes again/);
  NodeAssert.equal(messageFor("app", passed, []), null);
  NodeAssert.equal(messageFor("app", passed, [failed, passed]), null);
  NodeAssert.equal(messageFor("app", passed, [pipelineRun(false, "other")]), null);
});

NodeTest.test("a problem with Slack is told without the address, which is a secret", async (t) => {
  const bodies: string[] = [];
  const server = NodeHttp.createServer((request, response) => {
    let body = "";
    request.on("data", (text) => (body += text));
    request.on("end", () => {
      bodies.push(body);
      response.writeHead(request.url === "/good" ? 200 : 404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = `http://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}`;
  NodeAssert.equal(await sendToSlack(`${address}/good`, "hello"), null);
  NodeAssert.deepEqual(bodies, [`{"text":"hello"}`]);
  NodeAssert.equal(await sendToSlack(`${address}/secret`, "x"), "Slack answered with 404");
  const problem = await sendToSlack("http://127.0.0.1:1/secret", "x");
  NodeAssert.match(problem ?? "", /did not answer/);
  NodeAssert.doesNotMatch(problem ?? "", /secret/);
});

NodeTest.test("the logs of the steps can be searched, the newest first", (t) => {
  const cache = createTempDirectory(t);
  NodeAssert.deepEqual(searchLogs(cache, "x"), []);
  saveLogs(cache, "2026-12-30T10:00:00Z", [{ name: "unit tests", output: "Out of Memory\nok" }]);
  saveLogs(cache, "2026-12-30T11:00:00Z", [{ name: "../types", output: "out of memory" }]);
  NodeAssert.deepEqual(searchLogs(cache, "out of MEMORY"), [
    { place: "2026-12-30T11-00-00Z/-types", text: "out of memory" },
    { place: "2026-12-30T10-00-00Z/unit-tests", text: "Out of Memory" },
  ]);
});

NodeTest.test("a held job ends when a person releases it", async (t) => {
  const cache = createTempDirectory(t);
  t.mock.method(console, "log", () => {});
  const waiting = holdJob("/project", cache, 5, 10);
  setTimeout(() => NodeFS.writeFileSync(NodePath.join(cache, "release"), ""), 50);
  await waiting;
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(cache, "release")), false);
});
