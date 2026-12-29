# Run only the tests a change affects

```sh
node --no-warnings concorde/apps/cli/src/ffci-test.ts --root . --changed --why
```

`--changed` leaves out a test file that passed before and that no change since then affects. Use it on a branch for a quick answer.
**Run all tests before you merge.**

Concorde records which functions each test file ran. A file runs again when one of these changed:

- the text of a function it ran, or the top level of a module it uses
- a file or a Worker variable it read, or its snapshots
- the configuration, the lockfile or the version of Node

A new database migration affects every file that applies the migrations.

Some files always run, because their inputs cannot be known. These start a process, use the network modules of Node or write files.
Files that vitest runs always run too.

The output says how many files did not run. The report has their last results, marked with `isReused`.

## What it cannot see

A result that depends on the date, or on a server that `fetch` reaches, can change while your code does not. `--changed` does not
notice that.

Recording the functions costs time. When your change affects every file, a normal run is faster.
