import assert from "node:assert/strict";
import { test } from "node:test";

import { countParameters } from "./sql.ts";

test("question marks in strings, quoted names and comments are not parameters", () => {
  assert.equal(countParameters(`SELECT ?, '?', "a?", [b?], /* ? */ ? -- ?`), 2);
});

test("numbered parameters count up to the highest number", () => {
  assert.equal(countParameters("SELECT ?1, ?3, ?1"), 3);
});
