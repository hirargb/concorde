# insanely-fast-ci

Runs the full test suite of a Cloudflare Worker (vitest, D1, R2) in seconds, on one warm machine. No test is skipped and no result is
reused from an earlier run. The project has no packages of its own.

## How it is fast

1. **One compile.** esbuild builds the app and all test files into one script. Each test file runs that script again, so it gets fresh
   module state without a second compile.
2. **In process.** D1 is `node:sqlite` in memory and R2 is a map. There is no HTTP between a test and its database.
3. **Savepoints.** The storage isolation of each suite and test is a SQLite savepoint.
4. **One migration replay.** The first file that applies the migrations records them. The next file that sends the same statements gets
   the database image. A different statement continues from the exact state before it.
5. **Virtual timers.** When nothing else can run, the clock jumps to the next timer. A 3.5 s sleep costs about 1 ms.
6. **Processes, not threads.** SQLite threads in one process wait for one lock.
7. **Small crypto calls in place.** HMAC and digests of up to 64 KB skip the thread pool. The bytes are the same.

`expect` and `vi.spyOn` are vitest's own packages, taken from the tested project.

## Commands

    node bin/ffci.mjs <project>                      all steps of <project>/ffci.json, in parallel
    node bin/ffci-test.mjs --root <project> [name]   only the tests, or only the files that match a name
    node bin/ffci-compare.mjs fast.json vitest*.json compare with vitest's JSON reports, test by test

Needs Node 26. The tested project must have its `node_modules`.

## What it does not replace

Tests run in Node, not in `workerd`. Keep the real vitest run as the gate before a deploy. Known differences:

- Bindings other than D1, R2 and plain variables stop the run with an error.
- `meta.rows_read`, `meta.rows_written`, `meta.duration` and `meta.size_after` are not D1's real numbers.
- A constraint that is deferred to the end of a transaction is not checked at the end of a batch.
- A file with no result after 120 s fails (endless loop).
- Real network calls are blocked. `vi.useFakeTimers` accepts only `Date`.
- Time zone data is Node's. A test that needs the real runtime goes into `workerdOnly` in `ffci.json` with a reason. It is reported as
  deferred, never as passed.

## Measured

tringphone-server, commit 62f1068, 127 files, 1617 tests, Apple M1 with 8 cores, other work running (load 8 to 27), 30 Dec 2026.

| | before | now |
|---|---|---|
| Tests, same Mac | 206 s | 3.3 to 3.9 s |
| All steps of ffci.json at once, same Mac | not measured | 3.9 to 5.1 s |

The results were compared with vitest test by test, on the clean code and on a copy with 40 seeded faults. On both, 1616 tests agree and
the one deferred test is the only difference. On the faulty copy, vitest fails 236 tests and this tool fails the other 235.

## Tests

    node --no-warnings --test test/*.test.mjs
    FFCI_LIBS=<project with vitest installed> node --no-warnings --test test/*.test.mjs

Without `FFCI_LIBS`, the end-to-end tests are skipped and the output says so.
