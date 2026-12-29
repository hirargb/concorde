import * as fs from "node:fs";

import { History } from "../d1/history.ts";
import { adoptState, type PreparedState, prepareState } from "../d1/preparedState.ts";
import { describeError } from "../errors.ts";
import { failedFile } from "../results.ts";
import { loadTestLibraries, type TestLibraries } from "../vitest/libraries.ts";
import type { Exchanges, Reply, Request } from "./protocol.ts";
import { TestFileRunner } from "./testFileRunner.ts";

const history = new History();
let libraries: Promise<TestLibraries> | null = null;
let runner: TestFileRunner | null = null;

async function prepare({ root, directory, paths }: Exchanges["prepare"]["request"]) {
  libraries = loadTestLibraries(root);
  await libraries;
  const states: PreparedState[] = [];
  for (const { id, statements } of paths) {
    states.push(await prepareState(history, directory, id, statements));
  }
  return states;
}

async function load({ directory, script, config, states }: Exchanges["load"]["request"]) {
  if (!libraries) throw new Error("load before prepare");
  for (const state of states) adoptState(history, directory, state);
  runner = new TestFileRunner(config, await libraries, history, fs.readFileSync(script, "utf8"));
  return null;
}

async function run(file: string) {
  if (!runner) throw new Error("run before load");
  try {
    return await runner.run(file);
  } catch (error) {
    return failedFile(file, `harness fault: ${describeError(error)}`);
  }
}

async function answer(request: Request): Promise<Reply> {
  switch (request.kind) {
    case "prepare":
      return { reply: await prepare(request.payload) };
    case "load":
      return { reply: await load(request.payload) };
    case "run":
      return { reply: await run(request.payload) };
    case "finish":
      return { reply: history.usedPaths() };
  }
}

process.on("message", (request: Request) => {
  answer(request).then(
    (reply) => process.send?.(reply),
    (error: unknown) => {
      process.stderr.write(`${describeError(error)}\n`);
      process.exit(1);
    },
  );
});
