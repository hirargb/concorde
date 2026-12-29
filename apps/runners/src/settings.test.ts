import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { createTempDirectory } from "#testkit/project";

import { readRunnerSettings } from "./settings.ts";

function read(t: NodeTest.TestContext, settings: unknown) {
  const file = NodePath.join(createTempDirectory(t), "runners.json");
  NodeFS.writeFileSync(file, typeof settings === "string" ? settings : JSON.stringify(settings));
  return { ...readRunnerSettings(file), folder: NodePath.dirname(file) };
}

NodeTest.test("only the repositories are necessary", (t) => {
  const { folder, ...settings } = read(t, { repositories: [{ repository: "octo/website" }] });
  NodeAssert.deepEqual(settings, {
    repositories: [{ repository: "octo/website", machines: 1 }],
    labels: ["concorde"],
    sandboxUrl: "http://127.0.0.1:7070",
    githubUrl: "https://api.github.com",
    directory: NodePath.join(folder, "concorde-runners"),
  });
});

NodeTest.test("a wrong setting stops with its name", (t) => {
  const repositories = [{ repository: "octo/website" }];
  const cases: readonly (readonly [unknown, RegExp])[] = [
    ["{", /JSON/],
    [[], /must be an object/],
    [{ repositories, label: ["x"] }, /unknown settings: label/],
    [{ repositories: [] }, /at least one entry/],
    [{ repositories: [{ repository: "website" }] }, /an owner and a name/],
    [{ repositories: [{ repository: "octo/../x" }] }, /an owner and a name/],
    [{ repositories: [{ repository: "octo/website", machines: 0 }] }, /above 0/],
    [{ repositories, labels: [1] }, /list of texts/],
    [{ repositories, sandboxUrl: 7070 }, /"sandboxUrl" must be a text/],
  ];
  for (const [settings, message] of cases) {
    NodeAssert.throws(() => read(t, settings), { name: "ProjectError", message });
  }
});
