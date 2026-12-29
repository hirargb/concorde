import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { countParameters } from "./sql.ts";

NodeTest.test("question marks in strings, quoted names and comments are not parameters", () => {
  NodeAssert.equal(countParameters(`SELECT ?, '?', "a?", [b?], /* ? */ ? -- ?`), 2);
});

NodeTest.test("numbered parameters count up to the highest number", () => {
  NodeAssert.equal(countParameters("SELECT ?1, ?3, ?1"), 3);
});
