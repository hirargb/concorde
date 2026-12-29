import {
  env as bindings,
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  getQueueResult,
  waitOnExecutionContext,
} from "cloudflare:test";
import { it, vi } from "vitest";

import { compareAnswers, see } from "../observe.ts";
import worker, { batches } from "../src/index.ts";

const env = bindings as any;
compareAnswers("queue");

it("scheduled and batches", async () => {
  const c = createScheduledController({ cron: "* * * * *", scheduledTime: 1000 as any });
  const ctx = createExecutionContext();
  await worker.scheduled(c, env, ctx);
  await waitOnExecutionContext(ctx);
  await see("scheduled", () => env.KV.get("cron"));
  const b = createMessageBatch("jobs", [
    { id: "1", timestamp: new Date(1), attempts: 1, body: "bad" },
    { id: "2", timestamp: new Date(1), attempts: 2, body: { a: 1 } },
  ] as any);
  const x = createExecutionContext();
  await worker.queue(b, env, x);
  await see("batch result", () => getQueueResult(b, x));
  await see("batch seen", () => batches.splice(0));
  await see("batch no ts", () => createMessageBatch("jobs", [{ id: "1", body: 1 }] as any));
  await see("batch props", () => {
    const m = createMessageBatch("q", [
      { id: "1", timestamp: new Date(1), attempts: 1, body: 1 },
    ] as any);
    m.ackAll();
    m.retryAll();
    return [m.queue, Object.keys(m), getQueueResult(m, createExecutionContext())];
  });
  await see("batch ackall", () => {
    const m = createMessageBatch("q", [
      { id: "1", timestamp: new Date(1), attempts: 1, body: 1 },
    ] as any);
    m.messages[0].ack();
    m.messages[0].retry();
    m.retryAll({ delaySeconds: 3 } as any);
    return getQueueResult(m, createExecutionContext());
  });
});

it("queue", async () => {
  const wait = (n: number) =>
    vi.waitUntil(() => batches.flatMap((b) => b[1]).length >= n, { timeout: 4000, interval: 20 });
  await see("send", () => env.JOBS.send({ a: new Date(1), m: new Map([[1, 2]]) }));
  await see("send text", () => env.JOBS.send("t", { contentType: "text" }));
  await wait(2);
  await see("delivered", () => batches.splice(0));
  await see("sendBatch", () => env.JOBS.sendBatch([1, 2, 3, 4].map((body) => ({ body }))));
  await wait(4);
  await see("batched", () => batches.splice(0));
  await env.JOBS.send("bad");
  await wait(3);
  await see("retried then dead", () => batches.splice(0));
  await env.JOBS.sendBatch([{ body: "throw" }, { body: "fine" }]);
  await wait(6);
  await see("thrown", () => batches.splice(0));
  await see("nobody", () => env.NOBODY.send("x"));
  await see("not text", () => env.JOBS.send({}, { contentType: "text" }));
  await see("bad content type", () => env.JOBS.send("x", { contentType: "xml" }));
  await see("empty batch", () => env.JOBS.sendBatch([]));
});
