import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeTimersPromises from "node:timers/promises";

import { createTempDirectory } from "#testkit/project";

import { GitHub } from "./github.ts";
import { Records } from "./records.ts";
import { RunnerPool } from "./runnerPool.ts";
import { SandboxHost } from "./sandboxHost.ts";

const HOST_TOKEN = "host-token";
const GITHUB_TOKEN = "github-token";
const REPOSITORY = "octo/website";

/** Ends like GitHub's runner after a job, when the file `finish` appears or the machine is gone. */
const FAKE_RUNNER = `#!/bin/sh
echo "$@" > ../arguments
while [ ! -f ../finish ] && [ -f ../arguments ]; do sleep 0.05; done
cat ../finish
`;
const SUCCESS = "2026-01-01 00:00:00Z: Job build (22) completed with result: Succeeded\n";

async function serve(t: NodeTest.TestContext, listener: NodeHttp.RequestListener) {
  const server = NodeHttp.createServer(listener).listen(0, "127.0.0.1");
  await NodeEvents.once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as NodeNet.AddressInfo;
  return `http://127.0.0.1:${port}`;
}

async function bodyOf(message: NodeHttp.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of message) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}

async function until(what: string, isTrue: () => boolean): Promise<void> {
  for (let round = 0; round < 400; round += 1) {
    if (isTrue()) return;
    await NodeTimersPromises.setTimeout(25);
  }
  throw new Error(`waited 10 s for: ${what}`);
}

/** Each machine is a home folder, and its commands run in a real shell. */
async function createWorld(t: NodeTest.TestContext) {
  const root = createTempDirectory(t);
  const machines = new Map<string, string>();
  const runners = new Map<number, unknown>();
  const commands = new Map<NodeChildProcess.ChildProcess, string>();
  const failures = { create: 0, exec: 0, removal: 0 };
  let nextRunner = 1;
  /** The commands of a machine end with it. */
  const destroy = (id: string) => {
    const home = machines.get(id);
    machines.delete(id);
    for (const [child, machine] of commands) if (machine === id) child.kill("SIGKILL");
    if (home) NodeFS.rmSync(NodePath.join(home, ".concorde", "arguments"), { force: true });
  };

  const hostUrl = await serve(t, async (request, response) => {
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
      const { command } = JSON.parse(body);
      const child = NodeChildProcess.spawn("bash", ["-c", command], {
        env: { HOME: home, PATH: process.env["PATH"] },
      });
      commands.set(child, id);
      const output = { stdout: "", stderr: "" };
      child.stdout.on("data", (data) => (output.stdout += data));
      child.stderr.on("data", (data) => (output.stderr += data));
      const [code] = await NodeEvents.once(child, "close");
      commands.delete(child);
      if (!machines.has(id)) return answer(404, { error: `no sandbox ${id}` });
      return answer(200, { exit_code: code, ...output });
    }
    const file = searchParams.get("path") ?? "";
    if (request.method === "GET") return answer(200, NodeFS.readFileSync(file, "utf8"));
    NodeFS.writeFileSync(file, body);
    answer(200, {});
  });

  const githubUrl = await serve(t, async (request, response) => {
    const answer = (status: number, body?: unknown) => {
      response.writeHead(status).end(body && JSON.stringify(body));
    };
    const body = await bodyOf(request);
    if (request.headers.authorization !== `Bearer ${GITHUB_TOKEN}`) return answer(401, {});
    const base = `/repos/${REPOSITORY}/actions/runners/`;
    NodeAssert.ok(request.url?.startsWith(base), request.url);
    const last = (request.url ?? "").slice(base.length);
    if (request.method === "DELETE") {
      if (failures.removal > 0) {
        failures.removal -= 1;
        return answer(422, { message: "the runner is busy" });
      }
      return answer(runners.delete(Number(last)) ? 204 : 404);
    }
    NodeAssert.equal(last, "generate-jitconfig");
    const id = nextRunner++;
    runners.set(id, JSON.parse(body));
    answer(201, { runner: { id }, encoded_jit_config: `secret-${id}` });
  });

  const packed = NodePath.join(root, "packed");
  NodeFS.mkdirSync(packed);
  NodeFS.writeFileSync(NodePath.join(packed, "run.sh"), FAKE_RUNNER, { mode: 0o755 });
  const file = NodePath.join(root, "runner.tar.gz");
  NodeChildProcess.execFileSync("tar", ["-czf", file, "-C", packed, "run.sh"]);
  const archive = {
    url: `file://${file}`,
    sha256: NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(file)).digest("hex"),
  };

  const directory = NodePath.join(root, "records");
  const lines: string[] = [];
  const start = (count: number, sha256 = archive.sha256) => {
    const controller = new AbortController();
    const release = { ...archive, sha256 };
    const pool = new RunnerPool({
      host: new SandboxHost(hostUrl, HOST_TOKEN),
      github: new GitHub(githubUrl, GITHUB_TOKEN),
      records: new Records(directory),
      release: { arm64: release, aarch64: release, x86_64: release },
      labels: ["concorde"],
      signal: controller.signal,
      log: (line) => lines.push(line),
      retryMs: 20,
      maxRetryMs: 100,
    });
    const ended = pool.run([{ repository: REPOSITORY, machines: count }]);
    const finishAll = (text: string) => {
      for (const home of machines.values()) {
        const folder = NodePath.join(home, ".concorde");
        if (NodeFS.existsSync(folder)) NodeFS.writeFileSync(NodePath.join(folder, "finish"), text);
      }
    };
    t.after(async () => {
      controller.abort();
      for (const id of machines.keys()) destroy(id);
      await ended;
    });
    return { pool, ended, finishAll, abort: () => controller.abort() };
  };
  const ready = () => lines.filter((line) => line.includes("waits for a job")).length;
  const jobs = () => {
    const list = NodePath.join(directory, "jobs.jsonl");
    if (!NodeFS.existsSync(list)) return [];
    const text = NodeFS.readFileSync(list, "utf8").trim();
    return text.split("\n").map((line) => JSON.parse(line));
  };
  return { destroy, directory, machines, runners, failures, lines, start, ready, jobs };
}

NodeTest.test("a machine takes one job, and a new one replaces it", async (t) => {
  const world = await createWorld(t);
  const { finishAll } = world.start(2);
  await until("two machines", () => world.ready() === 2);
  const first = [...world.machines.keys()];
  const registered = { labels: ["concorde"], runner_group_id: 1 };
  for (const runner of world.runners.values())
    NodeAssert.partialDeepStrictEqual(runner, registered);

  const homes = [...world.machines.values()].map((home) => NodePath.join(home, ".concorde"));
  await until("the runner starts", () =>
    homes.every((home) => NodeFS.existsSync(NodePath.join(home, "arguments"))),
  );
  const given = homes.map((home) => NodeFS.readFileSync(NodePath.join(home, "arguments"), "utf8"));
  NodeAssert.deepEqual(given.toSorted(), ["--jitconfig secret-1\n", "--jitconfig secret-2\n"]);
  NodeAssert.ok(!homes.some((home) => NodeFS.existsSync(NodePath.join(home, "jit-config"))));

  finishAll(SUCCESS);
  await until("two new machines", () => world.ready() === 4);
  NodeAssert.equal(world.machines.size, 2);
  NodeAssert.ok(first.every((id) => !world.machines.has(id)));
  NodeAssert.deepEqual([...world.runners.keys()], [3, 4]);
  const [job] = world.jobs();
  NodeAssert.partialDeepStrictEqual(job, {
    repository: REPOSITORY,
    job: "build (22)",
    result: "Succeeded",
  });
  const log = NodePath.join(world.directory, "logs", `${job.machine}.log`);
  NodeAssert.equal(NodeFS.readFileSync(log, "utf8"), SUCCESS);
});

NodeTest.test("a restart continues with the job that runs", async (t) => {
  const world = await createWorld(t);
  const before = world.start(1);
  await until("a machine", () => world.ready() === 1);
  const [id] = world.machines.keys();
  // The process ends without a chance to clean up.
  before.abort();
  const after = world.start(1);
  after.finishAll(SUCCESS);
  await until("the job", () => world.jobs().length === 1);
  NodeAssert.equal(`sbx_${world.jobs()[0].machine.slice("concorde-".length)}`, id);
  await until("a new machine", () => world.ready() === 2);
  NodeAssert.equal(world.machines.size, 1);
});

NodeTest.test("a restart deletes machines that were not ready or are too many", async (t) => {
  const world = await createWorld(t);
  const before = world.start(2);
  await until("two machines", () => world.ready() === 2);
  before.abort();
  const half = { id: "sbx_00000000000000aa", name: "concorde-00000000000000aa" };
  world.machines.set(half.id, NodePath.join(world.directory, "half"));
  new Records(world.directory).save({
    ...half,
    repository: REPOSITORY,
    runnerId: null,
    folder: null,
  });
  world.start(1);
  await until("one machine", () => new Records(world.directory).machines.length === 1);
  NodeAssert.equal(world.machines.size, 1);
  NodeAssert.equal(world.runners.size, 1);
  NodeAssert.ok(!world.machines.has(half.id));
});

NodeTest.test("a full or silent host costs time and no job", async (t) => {
  const world = await createWorld(t);
  world.failures.create = 3;
  const { finishAll } = world.start(1);
  await until("a machine", () => world.ready() === 1);
  NodeAssert.equal(world.lines.filter((line) => line.includes("the host is full")).length, 3);
  const [id] = world.machines.keys();
  world.failures.exec = 10;
  finishAll(SUCCESS);
  await until("the job", () => world.jobs().length === 1);
  NodeAssert.equal(`sbx_${world.jobs()[0].machine.slice("concorde-".length)}`, id);
});

NodeTest.test("a machine that vanishes is replaced", async (t) => {
  const world = await createWorld(t);
  world.start(1);
  await until("a machine", () => world.ready() === 1);
  for (const id of world.machines.keys()) world.destroy(id);
  await until("a new machine", () => world.ready() === 2);
  NodeAssert.deepEqual([...world.runners.keys()], [2]);
  NodeAssert.deepEqual(world.jobs(), []);
});

NodeTest.test("a deletion that fails is tried again", async (t) => {
  const world = await createWorld(t);
  const { finishAll } = world.start(1);
  await until("a machine", () => world.ready() === 1);
  world.failures.removal = 1;
  finishAll(SUCCESS);
  await until("a new machine", () => world.ready() === 2);
  NodeAssert.ok(world.lines.some((line) => line.includes("cannot delete")));
  NodeAssert.equal(new Records(world.directory).machines.length, 1);
  NodeAssert.equal(world.runners.size, 1);
});

NodeTest.test("a runner with a wrong checksum never starts", async (t) => {
  const world = await createWorld(t);
  world.start(1, "0".repeat(64));
  await until("a failure", () => world.lines.some((line) => line.includes("wrong checksum")));
  NodeAssert.equal(world.runners.size, 0);
  NodeAssert.equal(world.ready(), 0);
});

NodeTest.test("removeAll leaves no machine and no runner", async (t) => {
  const world = await createWorld(t);
  const { abort } = world.start(2);
  await until("two machines", () => world.ready() === 2);
  abort();
  const { pool, abort: end } = world.start(1);
  end();
  NodeAssert.equal(await pool.removeAll(), true);
  NodeAssert.deepEqual([world.machines.size, world.runners.size], [0, 0]);
  NodeAssert.deepEqual(new Records(world.directory).machines, []);
});

NodeTest.test("no secret gets into the log or the records", async (t) => {
  const world = await createWorld(t);
  world.failures.create = 1;
  const { finishAll } = world.start(1);
  await until("a machine", () => world.ready() === 1);
  finishAll(SUCCESS);
  await until("a second machine", () => world.ready() === 2);
  const files = NodeFS.readdirSync(world.directory, { recursive: true, encoding: "utf8" })
    .map((file) => NodePath.join(world.directory, file))
    .filter((file) => NodeFS.statSync(file).isFile());
  const text = [...world.lines, ...files.map((f) => NodeFS.readFileSync(f, "utf8"))].join("\n");
  NodeAssert.ok(files.length >= 3);
  NodeAssert.doesNotMatch(text, /secret-\d|host-token|github-token/);
});
