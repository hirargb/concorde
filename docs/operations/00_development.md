# Development

There are two parts. The programs that run on a server are Rust, in `crates/`. What
runs next to your tests is TypeScript, because vitest and your tests live in Node.

## Check the Rust part

You need [rustup](https://rustup.rs). It reads the right version from
`rust-toolchain.toml`.

```sh
cargo fmt --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
```

Four tests are ignored. One is a helper, and three need
[a real sandbox host](../user/job-machines.md#the-sandbox-host).

## Check the TypeScript part

You need Node 26. There's no install and no build, so this works right after you
clone:

```sh
node --no-warnings scripts/check-conventions.ts
node --no-warnings --test 'apps/**/*.test.ts' 'packages/**/*.test.ts' 'scripts/**/*.test.ts'
```

You'll see skipped tests. They need vitest, and this repository has no packages.

## Run the skipped tests

Lend it the packages of another project:

```sh
FFCI_LIBS=/path/to/project node --no-warnings --test 'packages/runner/**/*.test.ts'
```

The project needs vitest and esbuild. The React test also wants `jsdom` and
`react-dom`, and the coverage test wants `@vitest/coverage-v8`.

**GitHub skips these too, so run them before you open a pull request.** If you can,
do it with vitest 3, 4 and 5. They differ more than you'd think.

## Change the example

`examples/basic` is what new users copy, so CI runs it with Concorde and with vitest
and compares the results. Its packages are the only ones in this repository. If you
update one, keep `yarn.lock` in the same commit.

## Check the types

This also borrows from another project:

```sh
node /path/to/project/node_modules/typescript/bin/tsc -p . --typeRoots /path/to/project/node_modules/@types
```

No output means no errors.

## Find your way around

[AGENTS.md](../../AGENTS.md) has the map of the packages and the code rules.
[How it works](../internals/01_architecture.md) explains the ideas behind them.
