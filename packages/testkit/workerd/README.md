# What workerd answers

These specs ask KV, queues, Durable Objects and the cache a lot of small questions.
`answers.json` has what the real runtime said (workerd 1.20250906.0, through
vitest-pool-workers 0.8.71). `packages/platforms/src/bindings.test.ts` asks our
simulation the same things.

## Record a new answer

1. Copy this folder somewhere else.
2. Link a `node_modules` that has `@cloudflare/vitest-pool-workers`.
3. Run vitest for one spec at a time.
4. Copy the line that starts with `ANSWERS` into `answers.json`.
