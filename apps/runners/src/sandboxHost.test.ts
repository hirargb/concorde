import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";

import { HOST_TOKEN, startStandInHost } from "#testkit/standInHost";

import { SandboxHost } from "./sandboxHost.ts";

/** Set both to run these tests against a real sandbox host. */
const { FFCI_SANDBOX_URL: REAL_URL, FFCI_SANDBOX_TOKEN: REAL_TOKEN } = process.env;
const isReal = Boolean(REAL_URL && REAL_TOKEN);
const needsRealHost = { skip: isReal ? false : "set FFCI_SANDBOX_URL and FFCI_SANDBOX_TOKEN" };

const newId = () => `sbx_${NodeCrypto.randomBytes(8).toString("hex")}`;

async function connect(t: NodeTest.TestContext) {
  if (REAL_URL && REAL_TOKEN) return { url: REAL_URL, host: new SandboxHost(REAL_URL, REAL_TOKEN) };
  const { url } = await startStandInHost(t);
  return { url, host: new SandboxHost(url, HOST_TOKEN) };
}

async function createMachine(t: NodeTest.TestContext) {
  const { host } = await connect(t);
  const id = newId();
  // The stand-in deletes its machines by itself.
  if (isReal) t.after(() => host.delete(id));
  await host.create(id);
  const run = (command: string, seconds = 60) => host.run(id, command, seconds);
  return { host, id, run };
}

NodeTest.test("a command gives its output and its exit code", async (t) => {
  const { run } = await createMachine(t);
  const command = `echo out; echo "it's an error" >&2; exit 3`;
  NodeAssert.deepEqual(await run(command), {
    exitCode: 3,
    stdout: "out\n",
    stderr: "it's an error\n",
  });
});

NodeTest.test(
  "a machine has what GitHub's runner needs, and its commands are not root",
  async (t) => {
    const { run } = await createMachine(t);
    const tools = await run("command -v bash curl tar >/dev/null && uname -m && id -u");
    NodeAssert.equal(tools.exitCode, 0);
    NodeAssert.match(tools.stdout, /^(x86_64|aarch64|arm64)\n[1-9]\d*\n$/);
  },
);

NodeTest.test("a process in the background outlives its command", async (t) => {
  const { run } = await createMachine(t);
  await run(`nohup sh -c 'sleep 1; echo done > "$HOME/late"' > /dev/null 2>&1 < /dev/null &`);
  const { stdout } = await run(`for _ in 1 2 3 4 5; do sleep 0.5; done; cat "$HOME/late"`);
  NodeAssert.equal(stdout, "done\n");
});

NodeTest.test("a command that takes too long ends", async (t) => {
  const { run } = await createMachine(t);
  const started = performance.now();
  NodeAssert.notEqual((await run("sleep 20", 1)).exitCode, 0);
  NodeAssert.ok(performance.now() - started < 10_000);
});

NodeTest.test("a file comes back as it was written, and a missing one is an error", async (t) => {
  const { host, id, run } = await createMachine(t);
  const home = (await run('printf %s "$HOME"')).stdout;
  const text = `first 'line'\n$HOME \u00e9\n${"x".repeat(200_000)}`;
  await host.write(id, `${home}/a file`, text);
  NodeAssert.equal(await host.read(id, `${home}/a file`), text);
  await NodeAssert.rejects(host.read(id, `${home}/missing`), { status: 404 });
});

NodeTest.test("an id is used once, and a deleted machine is gone", async (t) => {
  const { host, id, run } = await createMachine(t);
  await NodeAssert.rejects(host.create(id), { status: 409 });
  await host.delete(id);
  await host.delete(id);
  await NodeAssert.rejects(run("true"), { status: 404 });
});

NodeTest.test("a wrong token opens nothing", async (t) => {
  const { url } = await connect(t);
  await NodeAssert.rejects(new SandboxHost(url, "wrong").create(newId()), { status: 401 });
});

NodeTest.test("a machine starts without the files of an earlier one", needsRealHost, async (t) => {
  const first = await createMachine(t);
  await first.run("touch ~/left /tmp/left");
  await first.host.delete(first.id);
  const { run } = await createMachine(t);
  NodeAssert.notEqual((await run("ls ~/left /tmp/left")).exitCode, 0);
});

NodeTest.test("a machine reaches the internet but no private network", needsRealHost, async (t) => {
  const { run } = await createMachine(t);
  const open = (address: string) => run(`curl -s -m 5 -o /dev/null ${address}`);
  NodeAssert.equal((await open("https://api.github.com")).exitCode, 0);
  const gateway = (await run("ip route show default | awk '{print $3}'")).stdout.trim();
  NodeAssert.match(gateway, /^\d+(\.\d+){3}$/);
  for (const address of ["169.254.169.254", `${gateway}:22`, `${gateway}:7070`, "10.128.0.1"]) {
    NodeAssert.notEqual((await open(`http://${address}`)).exitCode, 0, address);
  }
});

NodeTest.test("a machine runs Docker containers", needsRealHost, async (t) => {
  const { run } = await createMachine(t);
  const { exitCode, stdout, stderr } = await run("docker run --rm hello-world", 120);
  NodeAssert.equal(exitCode, 0, stderr);
  NodeAssert.match(stdout, /Hello from Docker/);
});
