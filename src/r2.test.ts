import assert from "node:assert/strict";
import { test } from "node:test";

import { R2Bucket } from "./r2.ts";

async function createBucket() {
  const bucket = new R2Bucket();
  await bucket.put("a/1", "x", { httpMetadata: { contentType: "text/plain" } });
  await bucket.put("a/2", new Uint8Array([1, 2, 3]));
  await bucket.put("b", "y");
  return bucket;
}

test("get returns the body and the metadata, and a range returns a part", async () => {
  const bucket = await createBucket();
  const object = await bucket.get("a/1");
  assert.equal(object?.httpMetadata.contentType, "text/plain");
  assert.equal(await object?.text(), "x");
  const part = await bucket.get("a/2", { range: { offset: 1, length: 1 } });
  assert.deepEqual(await part?.bytes(), new Uint8Array([2]));
  assert.equal(await bucket.get("missing"), null);
});

test("list groups by delimiter and continues from a cursor", async () => {
  const bucket = await createBucket();
  const grouped = await bucket.list({ delimiter: "/" });
  assert.deepEqual(grouped.delimitedPrefixes, ["a/"]);
  assert.deepEqual(
    grouped.objects.map(({ key }) => key),
    ["b"],
  );

  const firstPage = await bucket.list({ limit: 2 });
  assert.equal(firstPage.truncated, true);
  const nextPage = await bucket.list({ cursor: firstPage.cursor ?? "" });
  assert.deepEqual(
    nextPage.objects.map(({ key }) => key),
    ["b"],
  );
  assert.equal(nextPage.truncated, false);
});

test("pop brings back what was deleted after push", async () => {
  const bucket = await createBucket();
  bucket.push();
  await bucket.delete(["a/1", "b"]);
  assert.equal(await bucket.get("b"), null);
  bucket.pop();
  assert.equal(await (await bucket.get("b"))?.text(), "y");
});
