# Development

You need Node 26. There is nothing to install.

```sh
node --no-warnings scripts/check-conventions.ts
node --no-warnings --test 'apps/**/*.test.ts' 'packages/**/*.test.ts' 'scripts/**/*.test.ts'
```

## The end-to-end tests

They need vitest and esbuild from another project. Point `FFCI_LIBS` at its folder:

```sh
FFCI_LIBS=path/to/project node --no-warnings --test 'packages/runner/**/*.test.ts'
```

The React test also needs `jsdom` and `react-dom` there, and the coverage test needs `@vitest/coverage-v8`. Without them, these tests are
skipped and the output says so. GitHub skips them, so run them before you open a pull request, with vitest 3, 4 and 5 if you can.

## The type check

It borrows TypeScript and the types of Node from another project:

```sh
node <project>/node_modules/typescript/bin/tsc -p . --typeRoots <project>/node_modules/@types
```
