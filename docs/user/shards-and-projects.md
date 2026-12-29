# Shards and vitest projects

## Split the tests over machines

Run one part on each machine, then join the reports:

```sh
node --no-warnings concorde/apps/cli/src/ffci-test.ts --root . --shard 2/3 --json part2.json
node --no-warnings concorde/apps/cli/src/ffci-merge.ts part1.json part2.json part3.json --json all.json
```

All machines must have the same files. The merge fails when a part is missing, when a test file did not run exactly once, or when a
test failed.

## Several projects in one config

`test.projects` works with folders, patterns, config files and inline configs, and with `extends`. If one project needs a plugin or an
option that Concorde lacks, that project runs in vitest and the others run in Concorde.
