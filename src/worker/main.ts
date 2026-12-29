import * as fs from "node:fs";

import { History } from "../d1/history.ts";
import { adoptState, type PreparedState, prepareState } from "../d1/preparedState.ts";
import { describeError } from "../errors.ts";
import { warmEnvironment } from "../platforms/nodePlatform.ts";
import type { TestFile } from "../project/testFiles.ts";
import { failedFile } from "../results.ts";
import { loadTestLibraries, type TestLibraries } from "../vitest/libraries.ts";
import type { Exchanges, Reply, Request, TracedResult } from "./protocol.ts";
import { TestFileRunner } from "./testFileRunner.ts";

// The same as in vitest, for tests that read a stack.
Error.stackTraceLimit = 100;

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

async function warm({ root, environments }: Exchanges["warm"]["request"]) {
  for (const environment of environments) await warmEnvironment(root, environment);
  return null;
}

async function load({
  root,
  directory,
  script,
  config,
  states,
  trace,
  coverage,
}: Exchanges["load"]["request"]) {
  if (!libraries) throw new Error("load before prepare");
  for (const state of states) adoptState(history, directory, state);
  const code = fs.readFileSync(script, "utf8");
  runner = new TestFileRunner(root, config, await libraries, history, code, {
    trace,
    coverage,
  });
  return null;
}

async function run(file: TestFile): Promise<TracedResult> {
  if (!runner) throw new Error("run before load");
  try {
    const result = await runner.run(file);
    return { result, trace: runner.takeTrace() };
  } catch (error) {
    const result = failedFile(file.name, `harness fault: ${describeError(error)}`);
    return { result, trace: null };
  }
}

async function answer(request: Request): Promise<Reply> {
  switch (request.kind) {
    case "prepare":
      return { reply: await prepare(request.payload) };
    case "warm":
      return { reply: await warm(request.payload) };
    case "load":
      return { reply: await load(request.payload) };
    case "run":
      return { reply: await run(request.payload) };
    case "finish":
      return { reply: { usedPaths: history.usedPaths(), counts: runner?.takeCounts() ?? null } };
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
