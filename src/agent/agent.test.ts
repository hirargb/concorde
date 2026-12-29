import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { describe, test, type TestContext } from "node:test";

import { createProject, createTempDirectory, needsLibraries } from "../../testkit/project.ts";
import { AgentServer, ArgumentError } from "./protocol.ts";

const COMMAND = path.join(import.meta.dirname, "../../bin/ffci-mcp.ts");
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

/** Starts the real command for one project. */
function connect(t: TestContext, root: string) {
  const child = spawn(process.execPath, ["--no-warnings", COMMAND, root], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const waiting = new Map<unknown, (answer: any) => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const answer = JSON.parse(line);
    waiting.get(answer.id)?.(answer);
  });
  let id = 0;
  const notify = (method: string, params: object) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  const send = (method: string, params: object = {}): Promise<any> => {
    const { promise, resolve } = Promise.withResolvers<any>();
    waiting.set(++id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return promise;
  };
  const call = async (name: string, given: object = {}) => {
    const { result } = await send("tools/call", { name, arguments: given });
    return { isError: result.isError, text: String(result.content[0].text) };
  };
  return { child, send, call, notify };
}

test("clients of both generations can start", async (t) => {
  const { send } = connect(t, createTempDirectory(t));
  const old = await send("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
  assert.equal(old.result.protocolVersion, "2025-06-18");
  const unknown = await send("initialize", { protocolVersion: "1900-01-01" });
  assert.equal(unknown.result.protocolVersion, "2025-11-25");
  const names = (answer: any) => answer.result.tools.map(({ name }: { name: string }) => name);
  const expected = ["run_tests", "run_steps", "show_history", "search_logs"];
  const listed = await send("tools/list");
  assert.deepEqual(names(listed), expected);
  assert.equal("resultType" in listed.result, false);

  const found = await send("server/discover", { _meta: META });
  assert.deepEqual(found.result.supportedVersions, ["2026-07-28"]);
  const modern = await send("tools/list", { _meta: META });
  assert.deepEqual([names(modern), modern.result.resultType], [expected, "complete"]);
  const version = { ...META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" };
  const refused = await send("tools/list", { _meta: version });
  assert.deepEqual(refused.error.data, { supported: ["2026-07-28"], requested: "1900-01-01" });
  assert.equal(refused.error.code, -32022);
  assert.equal((await send("server/discover")).error.code, -32602);
  assert.equal((await send("resources/list")).error.code, -32601);
});

test("an agent cannot give options, another folder or a command of the shell", async (t) => {
  const root = createTempDirectory(t);
  const { call, send } = connect(t, root);
  const wrong = [
    ["run_tests", { root: "/" }],
    ["run_tests", { files: "a" }],
    ["run_steps", { changed: "yes" }],
    ["show_history", { toString: true }],
    ["search_logs", {}],
  ] as const;
  for (const [name, given] of wrong) {
    const { isError, text } = await call(name, given);
    assert.deepEqual([isError, /argument/.test(text)], [true, true], `${name}: ${text}`);
  }
  const marker = path.join(root, "made-by-shell");
  assert.equal(
    (await call("search_logs", { text: `$(touch ${marker})` })).text,
    "no line has this text",
  );
  assert.equal((await call("search_logs", { text: "--runs=1" })).text, "no line has this text");
  assert.equal(fs.existsSync(marker), false);
  assert.equal((await send("tools/call", { name: "delete_all" })).error.code, -32602);
});

test("messages that are wrong or need no answer do not stop the server", async () => {
  const tool = {
    name: "wait",
    description: "",
    inputSchema: {},
    call: (_given: object, cancelled: AbortSignal) =>
      new Promise<{ ok: boolean; text: string }>((resolve, reject) => {
        if (_given && "bad" in _given) reject(new ArgumentError("bad"));
        cancelled.addEventListener("abort", () => resolve({ ok: false, text: "stopped" }));
      }),
  };
  const server = new AgentServer({ name: "x", version: "1", instructions: "", tools: [tool] });
  const send = (message: object) => server.answer(JSON.stringify({ jsonrpc: "2.0", ...message }));
  assert.match(JSON.stringify(await server.answer("{")), /-32700/);
  assert.equal(await send({ method: "notifications/initialized" }), null);
  const call = send({ id: 5, method: "tools/call", params: { name: "wait" } });
  await send({ method: "notifications/cancelled", params: { requestId: 5 } });
  assert.equal(await call, null, "a cancelled request gets no answer");
  const bad = send({
    id: 6,
    method: "tools/call",
    params: { name: "wait", arguments: { bad: 1 } },
  });
  assert.match(JSON.stringify(await bad), /"isError":true/);
});

describe("an agent that works on a project", needsLibraries, () => {
  test("sees the failure, and then the pass", async (t) => {
    const specs = { a: `it("adds", () => expect(1 + 1).toBe(3));`, b: `it("other", () => {});` };
    const root = createProject(t, specs);
    fs.writeFileSync(
      path.join(root, "ffci.json"),
      JSON.stringify({ steps: [{ name: "s", run: "echo marked-line; exit 1" }] }),
    );
    const { call } = connect(t, root);
    // Vitest cannot confirm in this small project, and the file name must select one file.
    const failed = await call("run_tests", { files: ["test/a"] });
    assert.equal(failed.isError, true);
    assert.match(failed.text, /FAIL 1 files/);
    const file = path.join(root, "test/a.spec.ts");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("toBe(3)", "toBe(2)"));
    const passed = await call("run_tests", { files: ["test/a"] });
    assert.deepEqual([passed.isError, /PASS 1 files, 1 passed/.test(passed.text)], [false, true]);
    assert.equal((await call("run_steps")).isError, true);
    assert.match((await call("search_logs", { text: "marked-line" })).text, /marked-line/);
    assert.match((await call("show_history")).text, /FAIL/);
  });
});
