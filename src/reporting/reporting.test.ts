import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { test } from "node:test";

import { createTempDirectory } from "../../testkit/project.ts";
import type { FileResult, TestResult } from "../results.ts";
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

test("a test is flaky only when the same code gave two results", () => {
  const name = "a.test.ts > waits";
  const names = (...entries: TestRunEntry[]) => findFlakyTests(entries).map((test) => test.name);
  assert.deepEqual(names(testRun("1", [name]), testRun("1", [])), [name]);
  assert.deepEqual(names(testRun("1", [name]), testRun("2", [])), [], "the code changed");
  assert.deepEqual(names(testRun("1", [name]), testRun("1", [name])), [], "it always fails");
  const didNotRun = testRun("1", [], { files: { "b.test.ts": 1 } });
  assert.deepEqual(names(testRun("1", [name]), didNotRun), [], "the file did not run again");
  assert.deepEqual(names(testRun("1", [], { retried: [name] })), [name]);
});

test("the history keeps what was added, and leaves out a broken line", (t) => {
  const cache = path.join(createTempDirectory(t), "cache");
  assert.deepEqual(readHistory(cache), []);
  addToHistory(cache, testRun("1", []));
  fs.appendFileSync(path.join(cache, "history.jsonl"), `{ "kind": "te\n null\n`);
  addToHistory(cache, pipelineRun(true, "main"));
  assert.deepEqual(
    readHistory(cache).map(({ kind }) => kind),
    ["tests", "steps"],
  );
});

test("the version of the code changes with every file that git does not ignore", async (t) => {
  const root = createTempDirectory(t);
  assert.equal(await readCodeVersion(root), null);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t.test", ...args]);
  git("init", "-q");
  fs.writeFileSync(path.join(root, ".gitignore"), "ignored\n");
  fs.writeFileSync(path.join(root, "a"), "1");
  git("add", ".");
  git("commit", "-q", "-m", "x");
  const id = async () => (await readCodeVersion(root))?.id;
  const clean = await id();
  assert.ok(clean);
  fs.writeFileSync(path.join(root, "ignored"), "1");
  assert.equal(await id(), clean);
  fs.writeFileSync(path.join(root, "new"), "1");
  const withNew = await id();
  assert.notEqual(withNew, clean);
  fs.writeFileSync(path.join(root, "new"), "2");
  assert.notEqual(await id(), withNew);
  assert.deepEqual(await listFiles(root), [".gitignore", "a", "new"]);
});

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

test("GitHub gets the file and the line, and no text can add a command", () => {
  const detail = "Error: 50%\n    at test/a.test.ts:12:5\n::error::fake";
  const annotations = toAnnotations({
    files: [file({ tests: [failedTest("a: b, c", detail)] }), file({ error: "no tests" })],
  });
  assert.deepEqual(
    annotations.map(({ line }) => line),
    [12, null],
  );
  const [first, second, ...more] = formatAnnotations(annotations);
  assert.equal(
    first,
    "::error file=test/a.test.ts,line=12,title=a%3A b%2C c::" +
      "Error: 50%25%0A    at test/a.test.ts:12:5%0A::error::fake",
  );
  assert.equal(second, "::error file=test/a.test.ts,title=the test file failed::no tests");
  assert.deepEqual(more, []);
});

test("the errors of the TypeScript compiler are read in both of its formats", () => {
  const output = [
    "src/a.ts(3,7): error TS2322: Type 'x'.",
    "src/b.ts:4:1 - error TS1005: ';' expected.",
    "Found 2 errors.",
  ].join("\n");
  assert.deepEqual(
    readTypeScriptErrors(output).map(({ file, line, message }) => [file, line, message]),
    [
      ["src/a.ts", 3, "TS2322: Type 'x'."],
      ["src/b.ts", 4, "TS1005: ';' expected."],
    ],
  );
});

test("Slack hears about a failure and the first pass after it, on the same branch", () => {
  const [failed, passed] = [pipelineRun(false, "main"), pipelineRun(true, "main")];
  assert.match(messageFor("app", failed, []) ?? "", /^app, main c00000000: CI failed: types/);
  assert.match(messageFor("app", passed, [failed]) ?? "", /passes again/);
  assert.equal(messageFor("app", passed, []), null);
  assert.equal(messageFor("app", passed, [failed, passed]), null);
  assert.equal(messageFor("app", passed, [pipelineRun(false, "other")]), null);
});

test("a problem with Slack is told without the address, which is a secret", async (t) => {
  const bodies: string[] = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (text) => (body += text));
    request.on("end", () => {
      bodies.push(body);
      response.writeHead(request.url === "/good" ? 200 : 404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  assert.equal(await sendToSlack(`${address}/good`, "hello"), null);
  assert.deepEqual(bodies, [`{"text":"hello"}`]);
  assert.equal(await sendToSlack(`${address}/secret`, "x"), "Slack answered with 404");
  const problem = await sendToSlack("http://127.0.0.1:1/secret", "x");
  assert.match(problem ?? "", /did not answer/);
  assert.doesNotMatch(problem ?? "", /secret/);
});

test("the logs of the steps can be searched, the newest first", (t) => {
  const cache = createTempDirectory(t);
  assert.deepEqual(searchLogs(cache, "x"), []);
  saveLogs(cache, "2026-12-30T10:00:00Z", [{ name: "unit tests", output: "Out of Memory\nok" }]);
  saveLogs(cache, "2026-12-30T11:00:00Z", [{ name: "../types", output: "out of memory" }]);
  assert.deepEqual(searchLogs(cache, "out of MEMORY"), [
    { place: "2026-12-30T11-00-00Z/-types", text: "out of memory" },
    { place: "2026-12-30T10-00-00Z/unit-tests", text: "Out of Memory" },
  ]);
});

test("a held job ends when a person releases it", async (t) => {
  const cache = createTempDirectory(t);
  t.mock.method(console, "log", () => {});
  const waiting = holdJob("/project", cache, 5, 10);
  setTimeout(() => fs.writeFileSync(path.join(cache, "release"), ""), 50);
  await waiting;
  assert.equal(fs.existsSync(path.join(cache, "release")), false);
});
