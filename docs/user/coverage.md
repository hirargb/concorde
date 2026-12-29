# Coverage

```sh
node --no-warnings concorde/apps/cli/src/ffci-test.ts --root . --coverage
```

This makes the reports of `test.coverage` in your vitest config and checks its `thresholds`. Every reporter works, because
the project's own `@vitest/coverage-v8` writes the reports.

You need vitest 4 or 5, and a run of all files on one machine. The `istanbul` provider and thresholds for file patterns stop the run
with an error.

The percentages can differ a little from vitest, because esbuild and Vite place some code at slightly different positions:

| Project | Runner | Statements | Functions | Branches | Lines | Time |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| jotai | vitest | 97.20% | 96.08% | 90.31% | 97.31% | 11.6 s |
| | Concorde | 97.20% | 96.08% | 90.31% | 97.31% | 4.4 s |
| hono | vitest | 97.84% | 97.67% | 95.50% | 97.81% | 12.2 s |
| | Concorde | 97.62% | 97.68% | 94.87% | 97.81% | 7.2 s |
