# Run all of CI at once

Tests are rarely the only step. List all of them in `ffci.json`, next to your
`package.json`:

```json
{
  "steps": [
    { "name": "tests", "tests": true },
    { "name": "types", "paths": ["src/**", "*.json"], "run": "yarn tsc --noEmit" },
    { "name": "bundle", "paths": ["src/**", "*.jsonc"], "run": "yarn wrangler deploy --dry-run" }
  ]
}
```

Then run them:

```sh
ffci.ts
```

They all start together, so CI takes as long as the slowest step. Run it a second
time and you'll see something like this:

```
ok          0.51s  tests  (0.92s of processor time)
unchanged   0.00s  types
PASS in 0.54s
```

## Skip steps that can't have changed

`types` was skipped because it has `paths`, it passed before, and none of those
files changed since.

**List every file the step reads.** If you forget one, the step can stay green
after a change that breaks it. To run everything anyway, use `ffci.ts --all`.

## Install packages first

Steps in `before` run one at a time, before the rest, and only if a file in `when`
changed:

```json
{
  "before": [{ "name": "install", "when": ["yarn.lock"], "run": "yarn install --immutable" }]
}
```

## Find flaky and slow tests

```sh
ffci-history.ts
```

You get the last runs, the slowest files, and every test that passed and failed
on the same code. To search the output of the last 100 runs:

```sh
ffci-history.ts --grep "timed out"
```

The history is in `node_modules/.cache/ffci`. It stays on your machine, and it's
gone if you delete `node_modules`.

## Use it on GitHub

Copy the [example workflow](../../examples/cloudflare-worker/fast.yml). It needs
a self-hosted runner, because the speed comes from a machine that stays warm.

**Only do this in a private repository.** In a public one, anyone can open a pull
request that runs code on your machine.

Failed tests and TypeScript errors show up on their lines in the pull request.

## Look around after a failure

```sh
ffci.ts --hold 30
```

If a step fails, the job waits 30 minutes with everything in place, and prints the
`ssh` command to get in.

## Get a message in Slack

Set `FFCI_SLACK_WEBHOOK`. You'll hear about a failure, and about the first pass
after it on that branch. Nothing else.
