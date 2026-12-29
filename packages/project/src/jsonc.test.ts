import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { parseJsonc } from "./jsonc.ts";

NodeTest.test(
  "comments and trailing commas go, and the same characters inside strings stay",
  () => {
    const text = `{
    "url": "https://a.test//x,]", // comment
    /* "gone": 1, */
    "list": [1, 2,],
  }`;
    NodeAssert.deepEqual(parseJsonc(text), { url: "https://a.test//x,]", list: [1, 2] });
  },
);
