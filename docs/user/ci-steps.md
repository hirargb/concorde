# Run all of CI with one command

Describe your steps in `ffci.json`, in the root of the project:

```json
{
  "before": [
    { "name": "install", "when": ["yarn.lock"], "run": "yarn install --immutable" }
  ],
  "steps": [
    { "name": "tests", "tests": true },
    { "name": "types", "paths": ["src/**", "*.json"], "run": "yarn tsc --noEmit" },
    { "name": "bundle", "paths": ["src/**", "*.jsonc"], "run": "yarn wrangler deploy --dry-run" }
  ]
}
```

```sh
node --no-warnings concorde/apps/cli/src/ffci.ts .
```

The steps in `before` run first, one after the other, and only when a file in `when` changed. All other steps run at the same time.

| Option | What it does |
| --- | --- |
| `--changed` | Runs [only the tests that a change affects](./changed-tests.md) |
| `--all` | Also runs the steps that passed before on the same files |
| `--hold 30` | After a failure, keeps the job for 30 minutes so that you can look at it over SSH |

## Steps that did not change

A step with `paths` does not run when it passed before on the same files. The patterns must name every file the step reads. If you
forget one, the step can report an old result. A pattern that matches no file is an error. Outside a git repository, every step runs.

## Flaky tests, history and logs

```sh
node --no-warnings concorde/apps/cli/src/ffci-history.ts .
node --no-warnings concorde/apps/cli/src/ffci-history.ts --grep "timed out" .
```

The first command shows the last runs, the slowest files and the flaky tests. A test is flaky when it passed only after another try,
or when it passed and failed on the same code. The second one searches the output of the last 100 runs.

The history stays in `node_modules/.cache/ffci`, on this machine.

## GitHub and Slack

In a GitHub job, each failed test and each TypeScript error appears at its line in the pull request.

Set `FFCI_SLACK_WEBHOOK` to get a message for a failure, and for the first pass after it on the same branch.

[`examples/cloudflare-worker`](../../examples/cloudflare-worker) has a workflow for a self-hosted runner. Use a self-hosted runner only
for a private repository, because in a public one a pull request from anyone could run code on your machine.
