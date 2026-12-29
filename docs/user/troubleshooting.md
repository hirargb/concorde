# Fix an error

Concorde stops when it isn't sure, so most errors name something in your config.

## no vitest config in ...

You're in the wrong folder, or your project has no `vitest.config`. Concorde needs
one, even if it's nearly empty.

## the vitest config uses what ffci lacks: test.sequence

Concorde doesn't know this option, and ignoring it could change your results. Copy
the config without it and pass the copy:

```sh
ffci-test.ts --config vitest.fast.config.ts
```

## this project has no esbuild

Vite 8 doesn't bring it anymore. Point to the esbuild of any other project:

```sh
FFCI_ESBUILD=/path/to/other/node_modules/esbuild ffci-test.ts
```

## ffci cannot simulate these bindings

Your Worker uses something from the [not yet](cloudflare-workers.md#not-yet) list.
There's no way around it for now.

## no test files found

The name you gave matches no path. Leave it out to run everything.

## every file ran, because the changes are not known

This is only a note, and your results are fine. `--changed` needs a lockfile, and
the note says if that's what is missing.

## step "types": no file for lib/**

A pattern in `paths` matches nothing, usually because of a typo or a moved folder.
Patterns start at the folder with `ffci.json`.

## --coverage needs vitest 4 or newer

Vitest 3 counts coverage in a different way. Use vitest itself, or upgrade.

## A test passes in vitest and fails here

You shouldn't see this, because vitest gets the last word. If you do, or if it's
the other way around, [send us the test](../../CONTRIBUTING.md).
