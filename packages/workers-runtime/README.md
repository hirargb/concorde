# Workers in memory

The bindings of a Cloudflare Worker, for projects that use
`@cloudflare/vitest-pool-workers`. The test runner finds them in the Wrangler config.

## Works

- **D1**, with your migrations and a clean database for each test
- **R2, KV, queues and the cache**
- **Durable Objects**, with SQL storage and alarms
- **Variables**

**Not yet:** service bindings, workflows, Hyperdrive, WebSockets, WebAssembly and
`fetchMock`. The run stops and names the binding.

## A pass here is not a pass in workerd

This code runs in Node, not in Cloudflare's own runtime (workerd). **Run your tests
once in real vitest before you deploy.** We asked both the same
[221 questions](../testkit/workerd) and got the same answers. These differences are
left:

- **D1 statistics.** `rows_read`, `rows_written`, `duration` and `size_after` in
  `meta` aren't real.
- **Deferred constraints.** D1 checks them when a batch ends. We don't.
- **Network calls.** They're blocked.
- **Time zones.** They come from Node, so a very recent rule change can differ.
- **Endless loops.** A file fails after 120 seconds without a result.

If a test needs workerd, name it in `ffci.json` and say why. It shows up as deferred,
and never counts as a pass:

```json
{
  "workerdOnly": [
    { "file": "test/hours.spec.ts", "test": "hours in Vancouver", "reason": "new time zone rule" }
  ]
}
```

## Where the time goes

**No HTTP to the database.** D1 is SQLite inside the test process, and R2 is a map.
A query is a function call.

**Undo, don't rebuild.** Each test gets a SQLite savepoint. When it ends, the
database rolls back.

**Migrations run once.** The first file that applies them records the statements.
The next file that sends the same ones gets the finished database. If a statement
differs, that file continues from the exact state before it.

**The clock jumps.** When only timers are left, there's nothing to wait for, so
time moves to the next one. Small HMACs and digests run in place for this reason:
the clock can't see work that waits in a thread pool.

**Processes, not threads.** SQLite threads in one process wait for the same lock.

## Change a binding

Ask the real runtime first. [`packages/testkit/workerd`](../testkit/workerd) has the
questions and workerd's answers. Record the new answer there, watch the test fail,
then change the simulation.

These modules don't know about vitest. That keeps the packages free of circles, and
`scripts/check-conventions.ts` makes sure it stays that way.
