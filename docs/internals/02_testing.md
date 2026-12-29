# Testing

## What to test

Every fix needs proof in its pull request. It needs a permanent test when the bug could come back unnoticed and would give a wrong
result, lose data, leave a process behind or open a security hole.

- Extend an existing test before you add a new one.
- Test at the lowest level that fails without the fix.
- Compare with vitest where you can. A test project that both runners execute proves more than an assertion we wrote ourselves.
- Skip a test only for missing packages, and say which ones.

Unit tests sit beside their module. `packages/testkit` makes the small projects for the end-to-end tests.

## Wait for an event, not for time

Await the promise, the message or the exit that marks the end. Poll only for something another process or the file system does, and give
the loop an end.

## The recorded answers of workerd

`packages/testkit/workerd` has questions to KV, queues, Durable Objects and the cache, with the answers of the real runtime. The
simulation must give the same ones. Record the answer from workerd first, then change the simulation.
