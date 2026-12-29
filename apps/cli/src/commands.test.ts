import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeTimersPromises from "node:timers/promises";

import { createProject, createTempDirectory, needsLibraries } from "#testkit/project";

const command = (name: string) => NodePath.join(import.meta.dirname, name);

async function waitUntil(condition: () => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 100 && !condition(); attempt++)
    await NodeTimersPromises.setTimeout(50);
  return condition();
}

function listProcesses() {
  const { stdout } = NodeChildProcess.spawnSync("ps", ["-Ao", "pid=,ppid=,stat="], {
    encoding: "utf8",
  });
  return stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([, , state]) => !state?.startsWith("Z"))
    .map(([pid, parent]) => ({ pid: Number(pid), parent: Number(parent) }));
}

function descendantsOf(pid: number): number[] {
  const children = listProcesses().filter(({ parent }) => parent === pid);
  return children.flatMap((child) => [child.pid, ...descendantsOf(child.pid)]);
}

NodeTest.test("ffci exits with 1 when a step fails", (t) => {
  const root = createTempDirectory(t);
  NodeFS.writeFileSync(
    NodePath.join(root, "ffci.json"),
    `{ "steps": [{ "name": "x", "run": "false" }] }`,
  );
  NodeAssert.equal(
    NodeChildProcess.spawnSync(process.execPath, [command("ffci.ts"), root]).status,
    1,
  );
});

NodeTest.test("long failure output reaches the reader completely", needsLibraries, (t) => {
  const failure = `expect("${"x".repeat(300)}").toBe("y");`;
  const specs = Array.from({ length: 300 }, (_, i) => `it("n${i}", () => { ${failure} });`);
  const root = createProject(t, { a: specs.join("\n") });
  const { status, stdout } = NodeChildProcess.spawnSync(
    process.execPath,
    [command("ffci-test.ts"), "--root", root],
    {
      encoding: "utf8",
      maxBuffer: 1e8,
    },
  );
  NodeAssert.equal(status, 1);
  NodeAssert.match(stdout.trim().split("\n").at(-1) ?? "", /^FAIL 1 files, 0 passed, 300 failed/);
});

NodeTest.test(
  "a cancelled job leaves no process and no temporary folder",
  needsLibraries,
  async (t) => {
    const root = createProject(t, {
      a: `it("spins", () => {
      require("node:fs").writeFileSync(env.STARTED, "");
      for (;;);
    });`,
    });
    const started = NodePath.join(root, "started");
    const temporary = NodePath.join(root, "tmp");
    NodeFS.mkdirSync(temporary);
    const wrangler = { main: "src/index.ts", vars: { STARTED: started } };
    NodeFS.writeFileSync(NodePath.join(root, "wrangler.jsonc"), JSON.stringify(wrangler));
    const steps = [
      { name: "tests", tests: true },
      { name: "slow", run: "sleep 300; true" },
    ];
    NodeFS.writeFileSync(NodePath.join(root, "ffci.json"), JSON.stringify({ steps }));

    const job = NodeChildProcess.spawn(process.execPath, [command("ffci.ts"), root], {
      env: { ...process.env, TMPDIR: temporary },
    });
    let family: number[] = [];
    const survivors = () => {
      const running = new Set(listProcesses().map(({ pid }) => pid));
      return family.filter((pid) => running.has(pid));
    };
    t.after(() => {
      job.kill("SIGKILL");
      for (const pid of survivors()) process.kill(pid, "SIGKILL");
    });

    NodeAssert.ok(
      await waitUntil(() => NodeFS.existsSync(started)),
      "the endless loop did not start",
    );
    NodeAssert.ok(job.pid);
    family = descendantsOf(job.pid);
    NodeAssert.ok(family.length >= 3, `found only ${family.length} processes`);
    job.kill("SIGTERM");
    const isClean = () => survivors().length === 0 && NodeFS.readdirSync(temporary).length === 0;
    NodeAssert.ok(
      await waitUntil(isClean),
      `left: ${survivors()} ${NodeFS.readdirSync(temporary)}`,
    );
  },
);

NodeTest.test("ffci-history shows the runs, the flaky tests and the output of the steps", (t) => {
  const root = createTempDirectory(t);
  const history = (...args: string[]) =>
    NodeChildProcess.spawnSync(process.execPath, [command("ffci-history.ts"), ...args, root], {
      encoding: "utf8",
    });
  NodeAssert.match(history().stdout, /no runs yet/);

  const step = { name: "types", run: "echo 'error: wrong type'; false" };
  NodeFS.writeFileSync(NodePath.join(root, "ffci.json"), JSON.stringify({ steps: [step] }));
  NodeChildProcess.spawnSync(process.execPath, [command("ffci.ts"), root]);
  NodeAssert.match(history().stdout, /FAIL .*types [\d.]+s\n\nNo flaky tests found/);

  const found = history("--grep", "WRONG type");
  NodeAssert.deepEqual(
    [found.status, found.stdout.split(": ").slice(1).join(": ")],
    [0, "error: wrong type\n"],
  );
  NodeAssert.equal(history("--grep", "not there").status, 1);
});
