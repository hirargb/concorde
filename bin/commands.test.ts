import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { createProject, createTempDirectory, needsLibraries } from "../testkit/project.ts";

const command = (name: string) => path.join(import.meta.dirname, name);

async function waitUntil(condition: () => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 100 && !condition(); attempt++) await sleep(50);
  return condition();
}

function listProcesses() {
  const { stdout } = spawnSync("ps", ["-Ao", "pid=,ppid=,stat="], { encoding: "utf8" });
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

test("ffci exits with 1 when a step fails", (t) => {
  const root = createTempDirectory(t);
  fs.writeFileSync(path.join(root, "ffci.json"), `{ "steps": [{ "name": "x", "run": "false" }] }`);
  assert.equal(spawnSync(process.execPath, [command("ffci.ts"), root]).status, 1);
});

test("long failure output reaches the reader completely", needsLibraries, (t) => {
  const failure = `expect("${"x".repeat(300)}").toBe("y");`;
  const specs = Array.from({ length: 300 }, (_, i) => `it("n${i}", () => { ${failure} });`);
  const root = createProject(t, { a: specs.join("\n") });
  const { status, stdout } = spawnSync(
    process.execPath,
    [command("ffci-test.ts"), "--root", root],
    {
      encoding: "utf8",
      maxBuffer: 1e8,
    },
  );
  assert.equal(status, 1);
  assert.match(stdout.trim().split("\n").at(-1) ?? "", /^FAIL 1 files, 0 passed, 300 failed/);
});

test("a cancelled job leaves no process and no temporary folder", needsLibraries, async (t) => {
  const root = createProject(t, {
    a: `it("spins", () => {
      require("node:fs").writeFileSync(env.STARTED, "");
      for (;;);
    });`,
  });
  const started = path.join(root, "started");
  const temporary = path.join(root, "tmp");
  fs.mkdirSync(temporary);
  const wrangler = { main: "src/index.ts", vars: { STARTED: started } };
  fs.writeFileSync(path.join(root, "wrangler.jsonc"), JSON.stringify(wrangler));
  const steps = [
    { name: "tests", tests: true },
    { name: "slow", run: "sleep 300; true" },
  ];
  fs.writeFileSync(path.join(root, "ffci.json"), JSON.stringify({ steps }));

  const job = spawn(process.execPath, [command("ffci.ts"), root], {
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

  assert.ok(await waitUntil(() => fs.existsSync(started)), "the endless loop did not start");
  assert.ok(job.pid);
  family = descendantsOf(job.pid);
  assert.ok(family.length >= 3, `found only ${family.length} processes`);
  job.kill("SIGTERM");
  const isClean = () => survivors().length === 0 && fs.readdirSync(temporary).length === 0;
  assert.ok(await waitUntil(isClean), `left: ${survivors()} ${fs.readdirSync(temporary)}`);
});

test("ffci-history shows the runs, the flaky tests and the output of the steps", (t) => {
  const root = createTempDirectory(t);
  const history = (...args: string[]) =>
    spawnSync(process.execPath, [command("ffci-history.ts"), ...args, root], { encoding: "utf8" });
  assert.match(history().stdout, /no runs yet/);

  const step = { name: "types", run: "echo 'error: wrong type'; false" };
  fs.writeFileSync(path.join(root, "ffci.json"), JSON.stringify({ steps: [step] }));
  spawnSync(process.execPath, [command("ffci.ts"), root]);
  assert.match(history().stdout, /FAIL .*types [\d.]+s\n\nNo flaky tests found/);

  const found = history("--grep", "WRONG type");
  assert.deepEqual(
    [found.status, found.stdout.split(": ").slice(1).join(": ")],
    [0, "error: wrong type\n"],
  );
  assert.equal(history("--grep", "not there").status, 1);
});
