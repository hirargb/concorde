# Development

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

## Check the types

This also borrows from another project:

```sh
node /path/to/project/node_modules/typescript/bin/tsc -p . --typeRoots /path/to/project/node_modules/@types
```

No output means no errors.

## Find your way around

[AGENTS.md](../../AGENTS.md) has the map of the packages and the code rules.
[How it works](../internals/01_architecture.md) explains the ideas behind them.
