# Your first run

You need Node 26, and a project with a vitest config and its `node_modules`.
Vitest 3, 4 and 5 all work.

## Get Concorde

```sh
git clone https://github.com/hirargb/concorde
export PATH="$PWD/concorde/apps/cli/src:$PATH"
```

The `export` lasts until you close the terminal. Put it in your shell profile,
with the full path, to keep it.

## Try the example first

[`examples/basic`](../../examples/basic) is a tiny project with two test files:

```sh
cd concorde/examples/basic
yarn install --frozen-lockfile --ignore-scripts
ffci-test.ts
```

## Run your tests

```sh
cd your-project
ffci-test.ts
```

Look at the last line:

```
PASS 2 files, 2 passed, 0 failed, 0 skipped. build 0.36s, total 0.40s
```

It says `FAIL` if anything failed, and the exit code is 1.

The next run is usually quicker, because Concorde remembers which files are slow
and starts those first.

## Run a few files

```sh
ffci-test.ts cart checkout
```

This runs every test file with `cart` or `checkout` in its path.

## Check it against vitest

Don't take our word for it. Run both and compare them test by test:

```sh
ffci-test.ts --json concorde.json
yarn vitest run --reporter=json --outputFile=vitest.json
ffci-compare.ts concorde.json vitest.json
```

If any test differs, that's a bug. [Tell us](../../CONTRIBUTING.md).

## When vitest steps in

Sometimes you'll see this:

```
CHECKED with vitest, because ffci cannot run or confirm it: test/price.test.ts
```

It means one of two things. The file uses `vi.mock`, which only vitest can run.
Or the file failed, so Concorde asked vitest for a second opinion. Vitest's
answer is the one that counts.

## Other options

| Option | Use it to |
| --- | --- |
| `--config <file>` | Use another vitest config |
| `--root <folder>` | Test a project in another folder |
| `--retry 2` | Try a failed test up to 2 more times |
| `--workers 4` | Limit the number of processes |
| `--json <file>` | Save the full report |
| `--no-confirm` | Skip the second opinion from vitest |

Next, [run only what you changed](changed-tests.md).
