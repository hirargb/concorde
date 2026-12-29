import * as NodeAssert from "node:assert/strict";
import * as NodeTest from "node:test";

import { R2Bucket } from "./r2.ts";

async function createBucket() {
  const bucket = new R2Bucket();
  await bucket.put("a/1", "x", { httpMetadata: { contentType: "text/plain" } });
  await bucket.put("a/2", new Uint8Array([1, 2, 3]));
  await bucket.put("b", "y");
  return bucket;
}

NodeTest.test("get returns the body and the metadata, and a range returns a part", async () => {
  const bucket = await createBucket();
  const object = await bucket.get("a/1");
  NodeAssert.equal(object?.httpMetadata.contentType, "text/plain");
  NodeAssert.equal(await object?.text(), "x");
  const part = await bucket.get("a/2", { range: { offset: 1, length: 1 } });
  NodeAssert.deepEqual(await part?.bytes(), new Uint8Array([2]));
  NodeAssert.equal(await bucket.get("missing"), null);
});

NodeTest.test("list groups by delimiter and continues from a cursor", async () => {
  const bucket = await createBucket();
  const grouped = await bucket.list({ delimiter: "/" });
  NodeAssert.deepEqual(grouped.delimitedPrefixes, ["a/"]);
  NodeAssert.deepEqual(
    grouped.objects.map(({ key }) => key),
    ["b"],
  );

  const firstPage = await bucket.list({ limit: 2 });
  NodeAssert.equal(firstPage.truncated, true);
  const nextPage = await bucket.list({ cursor: firstPage.cursor ?? "" });
  NodeAssert.deepEqual(
    nextPage.objects.map(({ key }) => key),
    ["b"],
  );
  NodeAssert.equal(nextPage.truncated, false);
});

NodeTest.test("pop brings back what was deleted after push", async () => {
  const bucket = await createBucket();
  bucket.push();
  await bucket.delete(["a/1", "b"]);
  NodeAssert.equal(await bucket.get("b"), null);
  bucket.pop();
  NodeAssert.equal(await (await bucket.get("b"))?.text(), "y");
});
