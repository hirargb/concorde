import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { createTempDirectory } from "#testkit/project";

import { hashFile } from "./inputs.ts";

NodeTest.test("the hash follows the content of a file and the names in a folder", (t) => {
  const folder = createTempDirectory(t);
  const file = NodePath.join(folder, "a");
  NodeAssert.equal(hashFile(file), "absent");
  NodeAssert.equal(hashFile(NodePath.join(folder, "a/b")), "absent");

  const empty = hashFile(folder);
  NodeFS.writeFileSync(file, "1");
  const [first, one] = [hashFile(file), hashFile(folder)];
  NodeAssert.equal(new Set(["absent", empty, first, one]).size, 4);

  NodeFS.writeFileSync(file, "2");
  NodeAssert.notEqual(hashFile(file), first);
  NodeAssert.equal(hashFile(folder), one, "a folder has only its names");
  NodeAssert.equal(hashFile(NodePath.join(file, "b")), "absent", "a file is not a folder");
});
