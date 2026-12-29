# Concorde

Named after the airliner that flew at twice the speed of sound. The word means agreement, and this tool must agree with vitest on every
test. The commands start with `ffci`.

Runs a full vitest suite on one warm machine with one compile. It supports Cloudflare Workers (D1, R2, KV,
queues, Durable Objects, the cache) and plain vitest projects (Node,
jsdom, React), with vitest 3, 4 and 5. A normal run executes every test and reuses no result. The project has no packages of its own.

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

- A file that replaces modules (`vi.mock` and similar) runs in vitest, at the same time as the others. `vi.resetModules` works here, and so does `vi.importActual` in a file without mocks.
- A file that failed here and passed in vitest starts in vitest next time, until its text or this tool changes.
- A file that fails here runs again in vitest, and that result counts. `--no-confirm` turns this off.
- The output names each file that vitest checked.
- A config option or a plugin that this tool does not know stops the run. Nothing is ignored silently.

## Only the tests that a change affects

`--changed` leaves out a test file that passed before and that no change since then affects. V8 reports which functions each file ran.
The file runs again when the text of one of these functions changed, or a file or a Worker variable that it read, its snapshots, the
configuration, the lockfile or the version of Node. `--why` prints the reason for each file that runs.

- A change inside a function affects the files that ran the function. A change at the top of a module affects every file that uses the
  module. A new database migration affects every file that applies the migrations.
- A file always runs when its inputs cannot be known: it starts a process, uses the network modules of Node, or writes files. The files
  that vitest runs always run too.
- The output names how many files did not run. Their last results are in the report, marked with `isReused`.
- What the tool cannot see: a result that depends on the date, or on a server that `fetch` reaches.
- **Use it for a quick answer on a branch, and a normal run before a merge.**

Following the functions costs time, so a run in which every file is affected is slower than a normal run.

## Commands

    node bin/ffci.ts <project>                      all steps of <project>/ffci.json, in parallel
    node bin/ffci.ts --changed <project>            the same, with only the tests that a change affects
    node bin/ffci.ts --all <project>                also the steps that passed before on the same files
    node bin/ffci.ts --hold 30 <project>            after a failure, keep the job for 30 minutes for SSH
    node bin/ffci-history.ts <project>              the last runs, the flaky tests and the slowest files
    node bin/ffci-history.ts --grep <text> ...      search the output of all steps of the last 100 runs
    node bin/ffci-test.ts --root <project> [name]   only the tests, or only the files that match a name
    node bin/ffci-test.ts --config <file> ...       with another vitest config
    node bin/ffci-test.ts --changed --why ...       only the tests that a change affects, with the reasons
    node bin/ffci-test.ts --retry 2 ...             run a failed test again, up to 2 times
    node bin/ffci-test.ts --coverage ...            the coverage reports and limits of the vitest config
    node bin/ffci-test.ts --shard 2/3 ...           one of three parts, and bin/ffci-merge.ts joins them
    node bin/ffci-mcp.ts <project>                  a server for coding agents
    node bin/ffci-cache.ts <empty folder>           a cache server for Nx, Turborepo and Bazel
    node bin/ffci-compare.ts fast.json vitest*.json compare with vitest's JSON reports, test by test

Needs Node 26, which runs the TypeScript files directly. There is no build. The tested project must have its `node_modules`.

## Several machines and several projects

`--shard 2/3` runs the second of three parts. All machines must have the same files, and each one writes its report with `--json`. Then one
job joins the reports. It fails when a part is absent, when a file did not run exactly once, or when a test failed:

    node bin/ffci-test.ts --root <project> --shard 2/3 --json part2.json
    node bin/ffci-merge.ts part1.json part2.json part3.json --json all.json

`test.projects` works with folders, patterns, config files and inline configs, with `extends`. A project that needs a plugin or an option
that this tool lacks runs in vitest, and the others run here.

## Coverage

`--coverage` makes the reports of `test.coverage` in the vitest config and checks its `thresholds`. V8 counts the blocks of the one compiled
script, and the project's own `@vitest/coverage-v8` converts the counts and writes the reports, so every reporter of vitest works. Before
that, `src/coverage/originalTree.ts` takes back what esbuild changed to join the modules.

It needs vitest 4 or 5 and a run of all files on one machine. Limits for file patterns and the provider `istanbul` stop the run with an
error. The positions in the source maps of esbuild and Vite differ a little, so the percentages differ a little too:

| project | tool | statements | functions | branches | lines | time |
|---|---|---|---|---|---|---|
| jotai | vitest | 97.20% | 96.08% | 90.31% | 97.31% | 11.6 s |
| | ffci | 97.20% | 96.08% | 90.31% | 97.31% | 4.4 s |
| hono | vitest | 97.84% | 97.67% | 95.50% | 97.81% | 12.2 s |
| | ffci | 97.62% | 97.68% | 94.87% | 97.81% | 7.2 s |

Both ran on the Linux machine of the section "Public projects". Each time is the mean of two runs that took turns.

## Steps, reports and history

- **Skipped steps.** A step with `"paths": ["src/**", "yarn.lock"]` does not run when it passed before on the same files. The paths must
  name every file that the step reads. A pattern that matches no file is an error. Outside a git repository the step always runs.
- **Flaky tests.** A test that passes only after another try is printed as `FLAKY`. `ffci-history` also finds the tests that failed and
  passed on the same code in different runs.
- **GitHub.** In a GitHub job, each failed test and each TypeScript error is shown at its line in the pull request, and the page of the run
  gets a summary.
- **Slack.** Set the environment variable `FFCI_SLACK_WEBHOOK`. A message goes out for a failure, and for the first pass after one on the
  same branch.
- The history, the logs and the records are in `node_modules/.cache/ffci` of the project, on this machine only.

## For coding agents

`bin/ffci-mcp.ts <project>` is a server for the Model Context Protocol over stdin and stdout. An agent can run the tests, run the steps of
`ffci.json`, read the history and search the logs. It works with the versions from 2024-11-05 to 2026-07-28. In Claude Code:

    claude mcp add ffci -- node --no-warnings <this folder>/bin/ffci-mcp.ts <project>

The agent cannot choose another folder and cannot give options. `run_steps` runs the commands of `ffci.json`, also those in `before`.

## A shared cache for Nx, Turborepo and Bazel

`bin/ffci-cache.ts <empty folder>` keeps the outputs of these tools for all machines. `FFCI_CACHE_TOKEN` is the secret for reading and
writing, and `FFCI_CACHE_READ_TOKEN` is an optional one that can only read, for jobs that must not change the cache. Each needs 32
characters or more. The server listens on this machine only. For others, use `--host` and a proxy with TLS.

| tool | settings |
|---|---|
| Nx | `NX_SELF_HOSTED_REMOTE_CACHE_SERVER=http://127.0.0.1:7650`, `NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN` |
| Turborepo | `TURBO_API=http://127.0.0.1:7650`, `TURBO_TOKEN`, `TURBO_TEAM` with any name |
| Bazel | `--remote_cache=http://127.0.0.1:7650/bazel/v1`, `--remote_header="Authorization=Bearer <token>"` |

An entry is visible only when it is complete, and it never changes, except for the action results of Bazel. At `--max-gb` (20) the server
deletes the entries that nobody used for the longest time. The tests follow the published interface of each tool. The tools themselves were
not run against it.

## Code

- `src/runTests.ts` runs the tests of a project, and `src/pipeline.ts` runs the steps of `ffci.json`.
- `src/project/` reads the project: its settings, its configuration and the compile.
- `src/selection/` finds the tests that a change affects.
- `src/coverage/` makes the coverage reports.
- `src/reporting/` is the history, the logs, GitHub, Slack and the hold.
- `src/agent/` is the server for coding agents, and `src/cacheServer/` is the cache server.
- `src/worker/` is the process that runs test files, and the pool that starts it.
- `src/platforms/` is what a test file runs on: the Workers platform, or Node with a vitest environment.
- `src/workers/` has the bindings of a Worker, such as KV, queues and Durable Objects.
- `src/vitest/` collects and executes the tests of one file. `src/confirm.ts` runs vitest itself.
- `src/d1/` and `src/r2.ts` are the storage. `src/virtualClock.ts` is the time.

## What it does not replace

Tests of a Worker run in Node, not in `workerd`. Keep the real vitest run as the gate before a deploy. Known differences:

- Other bindings, such as services, workflows and Hyperdrive, stop the run with an error.
- `meta.rows_read`, `meta.rows_written`, `meta.duration` and `meta.size_after` are not D1's real numbers.
- A constraint that is deferred to the end of a transaction is not checked at the end of a batch.
- A file with no result after 120 s fails (endless loop).
- Real network calls are blocked in Workers projects.
- KV, queues, Durable Objects and the cache gave the same answer as the real runtime (workerd 1.20250906.0) to all 221 recorded questions in
  `testkit/workerd`. Not simulated: WebSockets, `fetchMock`, a class in another Worker, and the position in the text of an SQL error.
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

30 Dec 2026, a Linux server with 8 virtual cores that also ran other services. Vitest 5.1.2 (redux: 4.0.5), complete installs from the
lockfiles, coverage off. Median of three alternating rounds, in seconds, with the check in vitest on.

| | tests | vitest | vitest `--no-isolate` | this tool |
|---|---|---|---|---|
| hono | 5889 | 9.10 | 5.19, 78 tests fail | 5.24 |
| jotai | 434 | 10.67 | 2.95, 108 tests fail | 3.16 |
| zustand | 298 | 2.78 | 1.76 | 1.92 |
| redux | 82 | 1.04 | 0.97 | 0.62 |

`--no-isolate` runs all files in the same modules and globals. This tool gives each file new ones. zustand has one file with `vi.mock`,
and the start of vitest for that file is most of its time here.

Each test gives the same result as in vitest. One hono file needs the check in vitest, because it spies on a module export. In copies with
seeded faults, vitest shows 893 failed tests in the files that this tool runs, and this tool fails all 893 without the check. An earlier
run with vitest 4 and zod, hono and jotai gave the same for 1027 failed tests.

hono ran with its main settings in one project. With its own config of five projects, all 7036 results are the same as in vitest. Vite 8 has no esbuild, so jotai needs
`FFCI_ESBUILD`, the folder of an esbuild package.

Of Cloudflare's own examples, `d1` runs here alone. `basics-unit-integration-self` and `request-mocking` pass with the check in vitest. The
examples with service bindings, workflows, WebAssembly, `define` or `globalSetup` stop with an error.

## Tests

    node --no-warnings --test 'src/**/*.test.ts' 'bin/*.test.ts'

The end-to-end tests need the environment variable `FFCI_LIBS`: the path of a project that has vitest installed. The React test
also needs `jsdom` and `react-dom` there. Without them these tests are skipped, and the output says so. This is the case on GitHub, because this project installs no packages.

The types are strict. This project has no TypeScript package, so the check uses one from another project:

    node <project>/node_modules/typescript/bin/tsc -p . --typeRoots <project>/node_modules/@types
