# How it works

This page is about the test runner. Vitest is slow for good reasons: it compiles
files on demand and gives each test file a fresh world. Concorde keeps the fresh
world and gets rid of most of the waiting.

## Where the time goes

**One compile.** esbuild puts the app and all test files in one script. Each test
file runs that script again and gets new modules, without a second compile.

**One process for many files.** A process loads vitest once and then runs file after
file. The slowest files start first, so no core waits for them at the end.

## Why you can trust a pass

The matchers, spies, snapshots and environments are vitest's own code, loaded from
your project. Concorde replaces what's around them.

A failure is easy to check: run it again in vitest. A wrong pass is worse, because
nobody looks. So:

- An option or plugin we don't know stops the run.
- We put faults into copies of real projects, and both runners must fail the same
  tests.

## Choices that look odd

**Coverage keeps dead code in the bundle.** esbuild would drop a function that
nobody calls, and the report would never show that it's untested.

**`--changed` tracks functions.** Many tests import the whole app. Tracking files
would run everything, every time.

**Commands never call `process.exit` at the end.** It cuts off output that is still
in a pipe, and long failure messages lose their last lines.
