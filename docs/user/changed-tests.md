# Run only what you changed

```sh
ffci-test.ts --changed
```

The first time, everything runs. After that, a test file runs only if your edit
can affect it.

## See why a file ran

Say `cart.ts` has two functions, `price` and `label`, and each has its own test
file. Change `price`, then ask for the reasons:

```sh
ffci-test.ts --changed --why
```

```
RAN test/price.test.ts: src/cart.ts changed
1 files did not run: they passed before, and no change affects them.
```

Both tests import `cart.ts`, but only one of them calls `price`. Concorde tracks
functions, not just files, so the other one is left alone.

## What counts as a change

A test file runs again if you touch any of these:

- a function it called, or the top level of a module it uses
- a file or a Worker variable it read, or its snapshots
- your vitest config, your lockfile or your Node version

A new database migration reruns every file that applies the migrations.

Some files run every time, because nobody can tell what they depend on. Those are
the files that start a process, open a network connection or write to disk, and
the ones that vitest runs.

## When not to use it

**Run everything before you merge.** `--changed` can't see that a date passed or
that a server gave a new answer.

It also won't help if you change something that every test uses. Tracking takes
time, so a plain run is quicker then.
