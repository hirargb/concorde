import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeTest from "node:test";

import { createProject, createTempDirectory, needsLibraries } from "#testkit/project";

import { AgentServer, ArgumentError } from "./protocol.ts";

const COMMAND = NodePath.join(import.meta.dirname, "ffci-mcp.ts");
const META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

/** Starts the real command for one project. */
function connect(t: NodeTest.TestContext, root: string) {
  const child = NodeChildProcess.spawn(process.execPath, ["--no-warnings", COMMAND, root], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const waiting = new Map<unknown, (answer: any) => void>();
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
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

NodeTest.test("clients of both generations can start", async (t) => {
  const { send } = connect(t, createTempDirectory(t));
  const old = await send("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
  NodeAssert.equal(old.result.protocolVersion, "2025-06-18");
  const unknown = await send("initialize", { protocolVersion: "1900-01-01" });
  NodeAssert.equal(unknown.result.protocolVersion, "2025-11-25");
  const names = (answer: any) => answer.result.tools.map(({ name }: { name: string }) => name);
  const expected = ["run_tests", "run_steps", "show_history", "search_logs"];
  const listed = await send("tools/list");
  NodeAssert.deepEqual(names(listed), expected);
  NodeAssert.equal("resultType" in listed.result, false);

  const found = await send("server/discover", { _meta: META });
  NodeAssert.deepEqual(found.result.supportedVersions, ["2026-07-28"]);
  const modern = await send("tools/list", { _meta: META });
  NodeAssert.deepEqual([names(modern), modern.result.resultType], [expected, "complete"]);
  const version = { ...META, "io.modelcontextprotocol/protocolVersion": "1900-01-01" };
  const refused = await send("tools/list", { _meta: version });
  NodeAssert.deepEqual(refused.error.data, { supported: ["2026-07-28"], requested: "1900-01-01" });
  NodeAssert.equal(refused.error.code, -32022);
  NodeAssert.equal((await send("server/discover")).error.code, -32602);
  NodeAssert.equal((await send("resources/list")).error.code, -32601);
});

NodeTest.test(
  "an agent cannot give options, another folder or a command of the shell",
  async (t) => {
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
      NodeAssert.deepEqual([isError, /argument/.test(text)], [true, true], `${name}: ${text}`);
    }
    const marker = NodePath.join(root, "made-by-shell");
    NodeAssert.equal(
      (await call("search_logs", { text: `$(touch ${marker})` })).text,
      "no line has this text",
    );
    NodeAssert.equal(
      (await call("search_logs", { text: "--runs=1" })).text,
      "no line has this text",
    );
    NodeAssert.equal(NodeFS.existsSync(marker), false);
    NodeAssert.equal((await send("tools/call", { name: "delete_all" })).error.code, -32602);
  },
);

NodeTest.test("messages that are wrong or need no answer do not stop the server", async () => {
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
  NodeAssert.match(JSON.stringify(await server.answer("{")), /-32700/);
  NodeAssert.equal(await send({ method: "notifications/initialized" }), null);
  const call = send({ id: 5, method: "tools/call", params: { name: "wait" } });
  await send({ method: "notifications/cancelled", params: { requestId: 5 } });
  NodeAssert.equal(await call, null, "a cancelled request gets no answer");
  const bad = send({
    id: 6,
    method: "tools/call",
    params: { name: "wait", arguments: { bad: 1 } },
  });
  NodeAssert.match(JSON.stringify(await bad), /"isError":true/);
});

NodeTest.describe("an agent that works on a project", needsLibraries, () => {
  NodeTest.test("sees the failure, and then the pass", async (t) => {
    const specs = { a: `it("adds", () => expect(1 + 1).toBe(3));`, b: `it("other", () => {});` };
    const root = createProject(t, specs);
    NodeFS.writeFileSync(
      NodePath.join(root, "ffci.json"),
      JSON.stringify({ steps: [{ name: "s", run: "echo marked-line; exit 1" }] }),
    );
    const { call } = connect(t, root);
    // Vitest cannot confirm in this small project, and the file name must select one file.
    const failed = await call("run_tests", { files: ["test/a"] });
    NodeAssert.equal(failed.isError, true);
    NodeAssert.match(failed.text, /FAIL 1 files/);
    const file = NodePath.join(root, "test/a.spec.ts");
    NodeFS.writeFileSync(file, NodeFS.readFileSync(file, "utf8").replace("toBe(3)", "toBe(2)"));
    const passed = await call("run_tests", { files: ["test/a"] });
    NodeAssert.deepEqual(
      [passed.isError, /PASS 1 files, 1 passed/.test(passed.text)],
      [false, true],
    );
    NodeAssert.equal((await call("run_steps")).isError, true);
    NodeAssert.match((await call("search_logs", { text: "marked-line" })).text, /marked-line/);
    NodeAssert.match((await call("show_history")).text, /FAIL/);
  });
});
