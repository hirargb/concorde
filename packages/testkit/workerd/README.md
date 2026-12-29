# Answers of the real Workers runtime

Each spec asks KV, queues, Durable Objects or the cache many small questions. `answers.json` has what workerd 1.20250906.0 answered through
vitest-pool-workers 0.8.71. `packages/platforms/src/bindings.test.ts` asks the simulation the same questions.

To record a new question, copy this folder, link a `node_modules` that has `@cloudflare/vitest-pool-workers`, and run vitest for one spec at a
time. The line that starts with `ANSWERS` has the new content.
