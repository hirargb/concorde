# Benchmarks

Measured on 30 December 2026. All times are for the tests only, with the check in vitest on and coverage off.

## A Cloudflare Worker with D1

A private project with 127 test files and 1,617 tests, on an Apple M1 with 8 cores and other work running.

| | vitest | Concorde |
| --- | ---: | ---: |
| The tests, with the project's own CI command | 206 s | 3.3 to 3.9 s |
| All steps of CI at the same time | not measured | 3.9 to 5.1 s |

1,616 tests give the same result. One is deferred, because it needs the time zone data of workerd. In a copy with 40 faults, vitest fails
236 tests. Concorde fails 235 of them, and the last one is the deferred test.

When the same Mac was busy or on battery, the tests took 7 to 14 s.

## Public projects

A Linux server with 8 virtual cores that also ran other services. Vitest 5.1.2, and 4.0.5 for redux. Each time is the median of three
rounds in which the runners took turns, in seconds.

| | Tests | vitest | vitest `--no-isolate` | Concorde |
| --- | ---: | ---: | ---: | ---: |
| hono | 5,889 | 9.10 | 5.19, but 78 tests fail | 5.24 |
| jotai | 434 | 10.67 | 2.95, but 108 tests fail | 3.16 |
| zustand | 298 | 2.78 | 1.76 | 1.92 |
| redux | 82 | 1.04 | 0.97 | 0.62 |

`--no-isolate` shares modules and globals between files. Concorde gives each file new ones. If your suite passes without isolation, as
zustand's does, that option can be the faster choice.

Every test gives the same result as in vitest. In copies with faults, vitest fails 893 tests in the files that Concorde runs, and Concorde
fails the same 893 without the check in vitest.

hono ran as one project with its main settings. With its own config of five projects, all 7,036 results are the same as in vitest.
Concorde used the esbuild of another project for jotai, because Vite 8 has none.

Of Cloudflare's own examples, `d1`, `kv-r2-caches`, `queues` and `durable-objects` run in Concorde alone.
`basics-unit-integration-self` and `request-mocking` pass with the check in vitest. The examples with service bindings, workflows,
WebAssembly or `define` stop with an error.
