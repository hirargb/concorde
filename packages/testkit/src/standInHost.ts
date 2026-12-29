import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodePath from "node:path";
import type * as NodeTest from "node:test";

import { createTempDirectory } from "./project.ts";

export const HOST_TOKEN = "host-token";

export async function serve(t: NodeTest.TestContext, listener: NodeHttp.RequestListener) {
  const server = NodeHttp.createServer(listener).listen(0, "127.0.0.1");
  await NodeEvents.once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as NodeNet.AddressInfo;
  return `http://127.0.0.1:${port}`;
}

export async function bodyOf(message: NodeHttp.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of message) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

/** A sandbox host whose machines are home folders. Their commands run in a real shell. */
export async function startStandInHost(t: NodeTest.TestContext) {
  const root = createTempDirectory(t);
  const machines = new Map<string, string>();
  const commands = new Map<number, string>();
  const failures = { create: 0, exec: 0 };

  const kill = (processGroup: number) => {
    try {
      process.kill(-processGroup, "SIGKILL");
    } catch {
      // It ended by itself.
    }
  };
  /** The commands of a machine end with it. */
  const destroy = (id: string) => {
    machines.delete(id);
    for (const [pid, machine] of commands) if (machine === id) kill(pid);
  };
  t.after(() => machines.forEach((_, id) => destroy(id)));

  const run = async (id: string, home: string, command: string, timeoutSeconds: number) => {
    const child = NodeChildProcess.spawn("bash", ["-c", command], {
      detached: true,
      env: { HOME: home, PATH: process.env["PATH"] },
    });
    const pid = child.pid ?? 0;
    commands.set(pid, id);
    const output = { stdout: "", stderr: "" };
    child.stdout.on("data", (data) => (output.stdout += data));
    child.stderr.on("data", (data) => (output.stderr += data));
    const timer = setTimeout(kill, timeoutSeconds * 1_000, pid);
    const [code] = await NodeEvents.once(child, "close");
    clearTimeout(timer);
    return { exit_code: code ?? 124, ...output };
  };

  const url = await serve(t, async (request, response) => {
    const { pathname, searchParams } = new URL(request.url ?? "", "http://host");
    const [, , , id = "", action] = pathname.split("/");
    const answer = (status: number, body: unknown) => {
      response.writeHead(status).end(typeof body === "string" ? body : JSON.stringify(body));
    };
    const body = await bodyOf(request);
    if (request.headers.authorization !== `Bearer ${HOST_TOKEN}`) return answer(401, {});
    if (request.method === "POST" && !id) {
      const { id: wanted } = JSON.parse(body);
      NodeAssert.match(wanted, /^sbx_[0-9a-f]{16}$/);
      if (failures.create > 0) {
        failures.create -= 1;
        return answer(503, { error: "the host is full" });
      }
      if (machines.has(wanted)) return answer(409, { error: `sandbox ${wanted} already exists` });
      const home = NodePath.join(root, wanted);
      NodeFS.mkdirSync(home);
      machines.set(wanted, home);
      return answer(201, { id: wanted });
    }
    const home = machines.get(id);
    if (!home) return answer(404, { error: `no sandbox ${id}` });
    if (request.method === "DELETE") {
      destroy(id);
      return answer(200, {});
    }
    if (action === "exec") {
      if (failures.exec > 0) {
        failures.exec -= 1;
        return answer(500, { error: "the host restarts" });
      }
      const { command, timeout_s: timeoutSeconds } = JSON.parse(body);
      const result = await run(id, home, command, timeoutSeconds);
      return machines.has(id) ? answer(200, result) : answer(404, { error: `no sandbox ${id}` });
    }
    const file = searchParams.get("path") ?? "";
    if (request.method === "PUT") NodeFS.writeFileSync(file, body);
    else if (!NodeFS.existsSync(file)) return answer(404, { error: `no file ${file}` });
    answer(200, request.method === "PUT" ? {} : NodeFS.readFileSync(file, "utf8"));
  });
  return { root, url, machines, failures, destroy };
}
