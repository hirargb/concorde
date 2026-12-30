# Benchmarks

Measured on 30 December 2026. The times are for the tests only, with vitest's second
opinion on and coverage off.

**In short:** these projects get 1.4 to 3.4 times faster.

## Public projects

A Linux server with 8 virtual cores and some other services on it. Vitest 5.1.2,
except redux with 4.0.5. The runners took turns, and each time is the median of three
rounds.

| | Tests | vitest | vitest `--no-isolate` | Concorde |
| --- | ---: | ---: | ---: | ---: |
| hono | 5,889 | 9.10 s | 5.19 s, 78 tests fail | 5.24 s |
| jotai | 434 | 10.67 s | 2.95 s, 108 tests fail | 3.16 s |
| zustand | 298 | 2.78 s | 1.76 s | 1.92 s |
| redux | 82 | 1.04 s | 0.97 s | 0.62 s |

**Try `--no-isolate` too.** It's built into vitest, and it's faster than Concorde on
zustand. The catch is that all files share their modules and globals, which breaks
some suites. Concorde gives each file its own.

Every test gave the same result as in vitest. In copies with faults, vitest failed
893 tests in the files Concorde runs, and Concorde failed the same 893 on its own.

Two notes on the setup. hono ran as a single project with its main settings. With its
own five projects, all 7,036 results match too. And jotai uses Vite 8, so we borrowed
esbuild from another project.
