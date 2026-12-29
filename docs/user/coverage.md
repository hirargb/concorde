# Get coverage

```sh
ffci-test.ts --coverage
```

You get the same reports that vitest writes, in the same place, and the run fails
if you're under your `thresholds`. All of it comes from `test.coverage` in your
vitest config.

## What you need

- Vitest 4 or 5, with `@vitest/coverage-v8` installed
- A full run on one machine, so no `--changed`, `--shard` or file names

The `istanbul` provider doesn't work. Neither do thresholds for single files or
folders.

## Why a number can differ

Vitest and Concorde compile your code with different tools, which can put a branch
in a slightly different place. jotai came out the same. hono was off by up to 0.63
points:

| | | Statements | Functions | Branches | Lines | Time |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| jotai | vitest | 97.20% | 96.08% | 90.31% | 97.31% | 11.6 s |
| | Concorde | 97.20% | 96.08% | 90.31% | 97.31% | 4.4 s |
| hono | vitest | 97.84% | 97.67% | 95.50% | 97.81% | 12.2 s |
| | Concorde | 97.62% | 97.68% | 94.87% | 97.81% | 7.2 s |

If you sit right on a threshold, leave yourself some room.
