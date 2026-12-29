#!/usr/bin/env node
import * as path from "node:path";
import { createInterface } from "node:readline";

import { AgentServer } from "../src/agent/protocol.ts";
import { createTools } from "../src/agent/tools.ts";
import { runCommand } from "../src/command.ts";
import { TOOL_VERSION } from "../src/plan.ts";

await runCommand(async (stopped) => {
  const server = new AgentServer({
    name: "insanely-fast-ci",
    version: TOOL_VERSION,
    instructions: "Runs the tests and the CI steps of one project on this computer.",
    tools: createTools(path.resolve(process.argv[2] ?? ".")),
  });
  stopped.addEventListener("abort", () => server.close());
  // Only messages of the protocol may go to stdout.
  for await (const line of createInterface({ input: process.stdin })) {
    if (line.trim() === "") continue;
    void server.answer(line).then((answer) => {
      if (answer) process.stdout.write(`${JSON.stringify(answer)}\n`);
    });
  }
  server.close();
  return true;
});
