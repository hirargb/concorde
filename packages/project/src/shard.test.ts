import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { parseShard, selectShard } from "./shard.ts";

NodeTest.test("every file is in exactly one part, and the parts have a similar size", () => {
  const files = Array.from({ length: 50 }, (_, i) => ({ name: `f${i}`, size: (i * 37) % 100 }));
  const parts = [1, 2, 3, 4].map((index) => selectShard(files, { index, count: 4 }));
  NodeAssert.deepEqual(
    parts.flatMap((part) => part.map(({ name }) => name)).sort(),
    files.map(({ name }) => name).sort(),
  );
  const sizes = parts.map((part) => part.reduce((sum, { size }) => sum + size, 0));
  NodeAssert.ok(Math.max(...sizes) - Math.min(...sizes) <= 10, sizes.join());
  const shuffled = files.toReversed();
  NodeAssert.deepEqual(
    selectShard(shuffled, { index: 2, count: 4 }),
    parts[1],
    "the order is not used",
  );
});

NodeTest.test("a wrong part is an error", () => {
  NodeAssert.deepEqual(parseShard("2/3"), { index: 2, count: 3 });
  for (const text of ["0/3", "4/3", "2", "a/b", "1/0", "1/2/3"]) {
    NodeAssert.throws(() => parseShard(text), /--shard needs/);
  }
});
