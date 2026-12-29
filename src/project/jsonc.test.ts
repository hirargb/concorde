import assert from "node:assert/strict";
import { test } from "node:test";

import { parseJsonc } from "./jsonc.ts";

test("comments and trailing commas go, and the same characters inside strings stay", () => {
  const text = `{
    "url": "https://a.test//x,]", // comment
    /* "gone": 1, */
    "list": [1, 2,],
  }`;
  assert.deepEqual(parseJsonc(text), { url: "https://a.test//x,]", list: [1, 2] });
});
