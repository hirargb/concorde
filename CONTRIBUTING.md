# Contributing

The most useful thing you can send is a test suite where Concorde and vitest disagree. Open an issue with the version of vitest, a small
test file, and the output of [`ffci-compare.ts`](docs/user/getting-started.md#compare-the-two-runners-yourself).

## Before you write code

- A small fix for a clear bug needs no issue.
- Open an issue first for a new binding, a new option or support for another test runner.
- A pull request that adds a package will be closed. Concorde installs nothing, and that is on purpose.

## What a pull request needs

1. One problem, and every change that the fix needs.
2. How you found the bug, what you ran, and what you saw.
3. A test when the bug could come back unnoticed. [Testing](docs/internals/02_testing.md) says when.
4. For a speed claim, times of alternating runs before and after.

[Development](docs/operations/00_development.md) has the setup, and [AGENTS.md](AGENTS.md) has the code rules.
