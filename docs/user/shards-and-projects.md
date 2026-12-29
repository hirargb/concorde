# Split a run over machines

One machine too slow? Give each one a part:

```sh
ffci-test.ts --shard 1/3 --json part1.json
ffci-test.ts --shard 2/3 --json part2.json
ffci-test.ts --shard 3/3 --json part3.json
```

Bring the reports together and join them:

```sh
ffci-merge.ts part1.json part2.json part3.json --json all.json
```

The merge is strict. If a machine died and its report is missing, it fails:

```
part 2 of 3 is there 0 times
```

All machines need the same commit. The merge also fails if they saw different test
files, or if a file didn't run exactly once.

## Projects in one config

If your vitest config has `test.projects`, just run `ffci-test.ts`. Folders,
patterns, config files and inline projects all work, and so does `extends`.

A project that needs a plugin Concorde doesn't know runs in vitest. The others
still get the speed.
