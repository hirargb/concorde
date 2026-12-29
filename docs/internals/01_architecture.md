# How it works

Vitest is slow for good reasons. It compiles files on demand, gives each test file
a fresh world, and talks to a real Workers runtime. Concorde keeps the fresh world
and gets rid of most of the waiting.

## Where the time goes

**One compile.** esbuild puts the app and all test files in one script. Each test
file runs that script again and gets new modules, without a second compile.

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

Only the first and the last one help a plain vitest project. That's why Workers
gain so much more.

## Why you can trust a pass

The matchers, spies, snapshots and environments are vitest's own code, loaded from
your project. Concorde replaces what's around them.

A failure is easy to check: run it again in vitest. A wrong pass is worse, because
nobody looks. So:

- An option, plugin or binding we don't know stops the run.
- A test that needs the real runtime is deferred, and never passes.
- We put faults into copies of real projects, and both runners must fail the same
  tests.

## Choices that look odd

**Coverage keeps dead code in the bundle.** esbuild would drop a function that
nobody calls, and the report would never show that it's untested.

**`--changed` tracks functions.** Almost every test of a Worker imports the whole
app. Tracking files would run everything, every time.

**Commands never call `process.exit` at the end.** It cuts off output that is still
in a pipe, and long failure messages lose their last lines.

**The Workers bindings don't know about vitest.** That keeps the packages free of
circles. `scripts/check-conventions.ts` makes sure it stays that way.
