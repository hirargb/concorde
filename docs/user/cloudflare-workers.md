# Test a Cloudflare Worker

If your project uses `@cloudflare/vitest-pool-workers`, there's nothing to set up:

```sh
ffci-test.ts
```

Concorde reads the bindings from your Wrangler config and runs them in memory.
Timers don't wait either. If your code sleeps for 3.5 seconds, the clock jumps.

## Works

- **D1**, with your migrations and a clean database for each test
- **R2, KV, queues and the cache**
- **Durable Objects**, with SQL storage and alarms
- **Variables**

## Not yet

- **Service bindings, workflows and Hyperdrive**
- **WebSockets and WebAssembly**
- **`fetchMock`**

If you use a binding from this list, the run stops and names it.

## Before you deploy

Run your tests once in real vitest. Concorde runs Workers code in Node, not in
Cloudflare's own runtime (workerd). We asked both the same
[221 questions](../../packages/testkit/workerd) about KV, queues, Durable Objects
and the cache, and got the same answers. These differences are left:

- **D1 statistics.** `rows_read`, `rows_written`, `duration` and `size_after` in
  `meta` aren't real.
- **Deferred constraints.** D1 checks them when a batch ends. Concorde doesn't.
- **Network calls.** They're blocked.
- **Time zones.** They come from Node, so a very recent rule change can differ.
- **Endless loops.** A file fails after 120 seconds without a result.

## Leave one test to workerd

Some tests need the real runtime. Name them in `ffci.json` and say why:

```json
{
  "workerdOnly": [
    { "file": "test/hours.spec.ts", "test": "hours in Vancouver", "reason": "new time zone rule" }
  ]
}
```

The test shows up as deferred. It never counts as a pass.
