# Concorde

Concorde makes CI faster on machines that you own, for any project. It has machines for GitHub jobs, a build cache, a runner for CI
steps and a fast runner for vitest suites. [How it works](docs/internals/01_architecture.md) has the ideas.

## What we never give up

1. **Vitest has the last word.** A wrong pass is the worst defect this project can have. If Concorde cannot know that a result is the
   same, the file runs in vitest or the run stops with an error.
2. **Speed that was measured.** A change that claims to be faster shows alternating runs against the version before it.
3. **Almost no packages.** The TypeScript code installs nothing: vitest, esbuild and V8's coverage tools come from the tested project.
   The Rust code has a few crates for HTTP and JSON, at exact versions. Write small code yourself before you add one.

## Where code lives

A program that runs on a server is Rust, in `crates`. Code that runs in Node next to the tests is TypeScript, in `apps` and `packages`.

- `apps/cli` has the commands. `apps/mcp` is the server for coding agents.
- `crates/concorde` is the program for servers. `crates/cache-server` is the build cache, and `crates/runners` gives each GitHub
  job a new machine. `crates/shared` and `crates/testkit` are the same idea as in `packages`.
- `packages/runner` runs the tests of a project: the plan, the processes and the check in vitest.
- `packages/project` reads the config of a project and compiles it.
- `packages/vitest-runtime` collects and executes the tests of one file.
- `packages/platforms` is what a test file runs on. `packages/workers-runtime` has the Cloudflare bindings, and
  `packages/virtual-time` has the clock.
- `packages/selection` finds the tests that a change affects. `packages/coverage` makes the reports.
- `packages/reporting` has the history, the logs, GitHub and Slack.
- `packages/shared` is for small modules that several packages use. `packages/testkit` is for tests only.

Import another package by its `#` name, such as `#shared/errors`, and a module of the same package by its relative path. There are no
barrel files. Only the root has a `package.json`: Node reads the `#` names from the nearest one, so a second one breaks them.

## Taste

- Complexity belongs at the edge. The adapter for vitest 3, 4 and 5 is one module, and the rest does not know the version.
- Inferred types over annotations. Use `unknown` and check it. `any` is an error.
- Import the modules of Node as namespaces: `import * as NodeFS from "node:fs"`.
- Write a comment only for a constraint, a quirk or a reason that the code cannot show, in 4 lines or fewer.
- Throw `ProjectError` for a problem in the tested project. The user sees its message without a stack.
- Never ignore a setting that Concorde does not know. Stop and name it.

In Rust:

- One thread for each thing that waits. Only the cache server is async, because it has many connections.
- An error is a `String` for the user, unless the code needs to know which one it is.
- `unsafe` is an error. `expect` is only for what cannot happen, and says why.

## Verifying

```sh
cargo fmt --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
node --no-warnings scripts/check-conventions.ts
node --no-warnings --test 'apps/**/*.test.ts' 'packages/**/*.test.ts' 'scripts/**/*.test.ts'
```

Set `FFCI_LIBS` to a project that has vitest, or the end-to-end tests are skipped. [Development](docs/operations/00_development.md) has the
type check. Read [Testing](docs/internals/02_testing.md) before you add or remove a test.

- Never run `ffci.ts` on a project before you read its `ffci.json`. The steps in `before` can install packages.
- Stop only the processes you started, by their id. Never stop a process because its name matches.

## Pull requests

- Work on a branch. Use a conventional title in plain words: `fix(runner): a cancelled job leaves no process`.
- State the problem, then the change, then what you ran and what you saw. "Tests pass" alone is not evidence.
- One problem for each pull request.

## Documentation

- Write for someone who wants to get one thing done. Name the task in the heading, show the command first, then say what to look for.
- Use short sentences, plain words and "you". Show real output, never invented output. Run each command before you document it.
- `docs/user/` is for people who use Concorde. `docs/internals/` has decisions and traps that the code cannot show.
  `docs/operations/` has setup and measurement.
- Do not list files, fields or functions that the code already names. Rewrite a page when a decision changes, and do not append to it.
- A number in the docs comes from a measurement that `docs/operations/01_benchmarks.md` describes.
