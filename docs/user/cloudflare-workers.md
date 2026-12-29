# Cloudflare Workers

Concorde runs the tests of a project that uses `@cloudflare/vitest-pool-workers`. It reads the bindings from your Wrangler config.

| Supported | Not supported |
| --- | --- |
| D1, R2, KV, queues, Durable Objects, the cache, variables | Service bindings, workflows, Hyperdrive, WebAssembly, WebSockets, `fetchMock` |

A binding that is not supported stops the run with an error.

## Tests run in Node

Keep one real vitest run before each deploy, because Concorde does not start workerd. These differences are known:

- `meta.rows_read`, `meta.rows_written`, `meta.duration` and `meta.size_after` are not the numbers of D1.
- At the end of a batch, Concorde does not check a constraint that is deferred to the end of the transaction. D1 does.
- Real network calls are blocked.
- Time zone data comes from Node.
- A file with no result after 120 s fails.
- Timers do not wait. When nothing else can run, the clock jumps to the next timer.

The simulated KV, queues, Durable Objects and cache give the same answer as workerd 1.20250906.0 to all
[221 recorded questions](../../packages/testkit/workerd).

## A test that needs workerd

Name it in `ffci.json` with a reason:

```json
{
  "workerdOnly": [
    { "file": "test/hours.spec.ts", "test": "hours in Vancouver", "reason": "needs the time zone data of workerd" }
  ]
}
```

Concorde reports it as deferred, never as passed.
