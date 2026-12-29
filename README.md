# insanely-fast-ci

Runs a full vitest suite on one warm machine with one compile. It supports Cloudflare Workers (D1, R2) and plain vitest projects (Node,
jsdom, React), with vitest 3 and 4. No test is skipped and no result is reused from an earlier run. The project has no packages of its
own.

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

Points 2 to 5 and 7 are for Workers. A plain vitest project gets the one compile and the warm processes, so it gains much less.

`expect`, `vi.spyOn`, the snapshots and the environments are vitest's own packages, taken from the tested project.

## Vitest has the last word

- A file that replaces modules (`vi.mock` and similar) runs in vitest, at the same time as the others. `vi.resetModules` works here.
- A file that failed here and passed in vitest starts in vitest next time, until its text or this tool changes.
- A file that fails here runs again in vitest, and that result counts. `--no-confirm` turns this off.
- The output names each file that vitest checked.
- A config option or a plugin that this tool does not know stops the run. Nothing is ignored silently.

## Commands

    node bin/ffci.ts <project>                      all steps of <project>/ffci.json, in parallel
    node bin/ffci-test.ts --root <project> [name]   only the tests, or only the files that match a name
    node bin/ffci-test.ts --config <file> ...       with another vitest config
    node bin/ffci-compare.ts fast.json vitest*.json compare with vitest's JSON reports, test by test

Needs Node 26, which runs the TypeScript files directly. There is no build. The tested project must have its `node_modules`.

## Code

- `src/runTests.ts` runs the tests of a project, and `src/pipeline.ts` runs the steps of `ffci.json`.
- `src/project/` reads the project: its settings, its configuration and the compile.
- `src/worker/` is the process that runs test files, and the pool that starts it.
- `src/platforms/` is what a test file runs on: the Workers platform, or Node with a vitest environment.
- `src/vitest/` collects and executes the tests of one file. `src/confirm.ts` runs vitest itself.
- `src/d1/` and `src/r2.ts` are the storage. `src/virtualClock.ts` is the time.

## What it does not replace

Tests of a Worker run in Node, not in `workerd`. Keep the real vitest run as the gate before a deploy. Known differences:

- Bindings other than D1, R2 and plain variables stop the run with an error.
- `meta.rows_read`, `meta.rows_written`, `meta.duration` and `meta.size_after` are not D1's real numbers.
- A constraint that is deferred to the end of a transaction is not checked at the end of a batch.
- A file with no result after 120 s fails (endless loop).
- Real network calls are blocked in Workers projects.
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

### Public projects

30 Dec 2026, same Mac with much other work (load 27 to 33). Median of three alternating rounds, in seconds. The packages were linked from
another project, so some files cannot load a package. They fail in both runners, and this tool then also runs them in vitest.

| | tests | vitest 4.1.5 | vitest, faster option | this tool | without the check in vitest |
|---|---|---|---|---|---|
| zod | 2743 | 24.5 | | 7.8 | 6.7 |
| hono | 5646 | 18.5 | | 8.8 | 11.2 |
| jotai | 397 | 19.7 | 8.5 (`vmThreads`) | 11.7 | 5.7 |
| zustand | 239 | 4.9 | 2.7 (`--no-isolate`) | 6.3 | 5.8 |
| redux | 40 | 1.3 | | 1.6 | 0.9 |

Every test gives the same result as in vitest. In copies of zod, hono and jotai with 15 seeded faults each, vitest shows 1027 failed tests.
Without the check in vitest, this tool also fails all 1027. **For a small suite, use vitest itself: this tool is not faster there.**

Of Cloudflare's own examples, `d1` runs here alone. `basics-unit-integration-self` and `request-mocking` pass with the check in vitest. The
examples with KV, Durable Objects, queues, WebAssembly, `define` or `globalSetup` stop with an error.

## Tests

    node --no-warnings --test 'src/**/*.test.ts' 'bin/*.test.ts'

The end-to-end tests need the environment variable `FFCI_LIBS`: the path of a project that has vitest installed. The React test
also needs `jsdom` and `react-dom` there. Without them these tests are skipped, and the output says so. This is the case on GitHub, because this project installs no packages.

The types are strict. This project has no TypeScript package, so the check uses one from another project:

    node <project>/node_modules/typescript/bin/tsc -p . --typeRoots <project>/node_modules/@types
