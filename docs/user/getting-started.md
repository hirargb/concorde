# Getting started

Concorde needs Node 26 and a project with its `node_modules` in place. It works with vitest 3, 4 and 5.

```sh
node --no-warnings concorde/apps/cli/src/ffci-test.ts --root path/to/your/project
```

The last line has the result. The exit code is 0 when all tests passed.

## Options

| Option | What it does |
| --- | --- |
| `<text>` | Runs only the test files whose path contains the text |
| `--config <file>` | Uses another vitest config |
| `--changed` | Leaves out [the files that no change affects](./changed-tests.md) |
| `--changed --why` | Also prints why each file runs |
| `--retry 2` | Runs a failed test again, up to 2 times |
| `--coverage` | Makes the [coverage reports](./coverage.md) |
| `--shard 2/3` | Runs [one part](./shards-and-projects.md) of the suite |
| `--workers 4` | Sets the number of processes |
| `--json <file>` | Writes the full report |
| `--no-confirm` | Does not repeat failed files in vitest |

## Which files run in vitest

- A file that replaces modules, for example with `vi.mock`, starts in vitest.
- A file that fails in Concorde runs again in vitest, and that result counts.
- A file that failed in Concorde and passed in vitest starts in vitest next time, until its text or Concorde changes.

The output names each of these files.

## Compare the two runners yourself

Write a JSON report with each runner, then compare them test by test:

```sh
node --no-warnings concorde/apps/cli/src/ffci-test.ts --root . --json concorde.json
yarn vitest run --reporter=json --outputFile=vitest.json
node --no-warnings concorde/apps/cli/src/ffci-compare.ts concorde.json vitest.json
```

## If it stops with an error

**"esbuild" is missing.** Vite 8 no longer brings esbuild. Set `FFCI_ESBUILD` to the folder of an esbuild package.

**An option or a plugin is not supported.** Concorde stops instead of ignoring it. You can pass a simpler config with `--config`.
