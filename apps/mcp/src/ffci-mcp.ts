#!/usr/bin/env node
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import { runCommand } from "#shared/command";
import { TOOL_VERSION } from "#shared/toolVersion";

import { AgentServer } from "./protocol.ts";
import { createTools } from "./tools.ts";

await runCommand(async (stopped) => {
  const server = new AgentServer({
    name: "concorde",
    version: TOOL_VERSION,
    instructions: "Runs the tests and the CI steps of one project on this computer.",
    tools: createTools(NodePath.resolve(process.argv[2] ?? ".")),
  });
  stopped.addEventListener("abort", () => server.close());
  // Only messages of the protocol may go to stdout.
  for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
    if (line.trim() === "") continue;
    void server.answer(line).then((answer) => {
      if (answer) process.stdout.write(`${JSON.stringify(answer)}\n`);
    });
  }
  server.close();
  return true;
});
