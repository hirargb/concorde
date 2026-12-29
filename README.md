<h1 align="center">Concorde</h1>

<p align="center">
  <b>The vitest suite you already have, in a fraction of the time.</b><br>
  One compile, warm processes, and an in-memory Cloudflare runtime. No packages to install.
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="#what-you-get">What you get</a> ·
  <a href="#commands">Commands</a> ·
  <a href="#good-to-know">Good to know</a> ·
  <a href="docs/README.md">Docs</a>
</p>

## Quickstart

You need Node 26. Clone the repository and point it at a project that uses vitest:

```sh
git clone https://github.com/hirargb/concorde
node --no-warnings concorde/apps/cli/src/ffci-test.ts --root path/to/your/project
```

Node runs the TypeScript directly, so there is no build. Concorde reads your vitest config and uses the vitest and esbuild that
your project already has. [Getting started](docs/user/getting-started.md) covers the options.

## Benchmarks

| Suite | Tests | vitest | Concorde | |
| --- | ---: | ---: | ---: | --- |
| A private Cloudflare Worker with D1 | 1,617 | 206 s | 3.3 to 3.9 s | **over 50x faster** |
| jotai | 434 | 10.67 s | 3.16 s | **3.4x faster** |
| hono | 5,889 | 9.10 s | 5.24 s | **1.7x faster** |
| redux | 82 | 1.04 s | 0.62 s | **1.7x faster** |
| zustand | 298 | 2.78 s | 1.92 s | **1.4x faster** |

The Worker gains the most because its time went into migrations, database calls over HTTP and real timers. If your suite is small
and has none of those, expect a modest gain. [How each number was measured](docs/operations/01_benchmarks.md).

## What you get

- **The same results.** A test file that fails in Concorde runs again in vitest, and the vitest result counts.
- **Cloudflare Workers without workerd.** D1, R2, KV, queues, Durable Objects and the cache run in memory, inside the test process.
- **Only the tests you affected.** `--changed` knows which functions each test file ran, and leaves out the files your edit cannot reach.
- **All of CI in one command.** Run the type check, the tests and the build side by side, and skip the steps whose files did not change.
- **Flaky tests by name.** Concorde keeps a history and finds the tests that both passed and failed on the same code.
- **Coverage, shards and vitest projects.** They read the settings you already have.
- **A server for coding agents.** Claude Code and other MCP clients can run the tests and search the logs.
- **A remote cache.** One small server for Nx, Turborepo and Bazel.

## Commands

The commands start with `ffci` and live in `apps/`.

| Goal | Command |
| --- | --- |
| Run every test | `ffci-test.ts --root <project>` |
| Run the files whose path contains a word | `ffci-test.ts --root <project> cart` |
| Run only what your change affects | `ffci-test.ts --root <project> --changed` |
| Make the coverage reports | `ffci-test.ts --root <project> --coverage` |
| Run one of three parts | `ffci-test.ts --root <project> --shard 2/3` |
| Run all steps of CI | `ffci.ts <project>` |
| See flaky tests and slow files | `ffci-history.ts <project>` |
| Serve a coding agent | `ffci-mcp.ts <project>` |
| Serve a build cache | `ffci-cache.ts <empty folder>` |

## Good to know

Concorde is young. Know these limits before you rely on it:

- **Worker tests run in Node, not in workerd.** Keep one real vitest run before each deploy.
- **Files with `vi.mock` run in vitest.** You get the right result, without the speed.
- **No Jest, and no vitest browser mode.**
- **An unknown config option or plugin stops the run.** Concorde does not guess what it would have done.
- **Next.js has not been tested.**

[What works for Workers, and what differs](docs/user/cloudflare-workers.md)

## Contributing

[CONTRIBUTING.md](CONTRIBUTING.md) has the setup and the rules. [The architecture page](docs/internals/01_architecture.md) explains
where the time goes and why the results can be trusted.

The name comes from the airliner that crossed the Atlantic at twice the speed of sound. The word also means agreement.
