AGENTS.md has the rules of this repository.

The worst defect is a wrong pass: a test that Concorde reports as passed and vitest would fail.

These are intentional, so do not report them:

- The steps of `ffci.json` run in a shell. They are the commands of the project's owner.
- An error in the Rust code is a `String` when only the user reads it.
- `packages/workers-runtime` blocks network calls and does not give real D1 statistics. Its README says so.
