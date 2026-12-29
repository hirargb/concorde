<h1 align="center">Concorde</h1>

<p align="center">
  <b>Faster CI on your own machines.</b><br>
  For any project on GitHub, in any language.
</p>

<p align="center">
  <a href="#whats-in-it">What's in it</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="#benchmarks">Benchmarks</a> ·
  <a href="#commands">Commands</a> ·
  <a href="#good-to-know">Good to know</a> ·
  <a href="docs/README.md">Docs</a>
</p>

## What's in it

Four parts. Use one or all of them.

| Part | What it does | Works with |
| --- | --- | --- |
| [Job machines](docs/user/job-machines.md) | Gives each GitHub job a new machine on your server | Any workflow |
| [Build cache](docs/user/build-cache.md) | Reuses builds from other machines | Nx, Turborepo and Bazel |
| [CI steps](docs/user/ci-steps.md) | Runs your steps side by side and skips the ones whose files didn't change | Any command |
| [Test runner](#quickstart) | Runs your vitest suite much faster | vitest 3, 4 and 5 |

The first two are a single Rust program of about 1 MB. The other two run in Node, next to your code.

## Quickstart

The test runner is the quickest to try. You need Node 26 and a project with a vitest config.

```sh
git clone https://github.com/hirargb/concorde
export PATH="$PWD/concorde/apps/cli/src:$PATH"
```

Go to your project and run its tests:

```sh
cd your-project
ffci-test.ts
```

That's all. There's nothing to install or build. Concorde reads your vitest config and uses the vitest you already have.

On Vite 8, set `FFCI_ESBUILD` to the folder of an esbuild package first. Vite stopped shipping it.

## What the test runner is good at

- **Slow Cloudflare Workers tests.** D1, KV, R2, queues and Durable Objects run in memory. A 3.5 second sleep takes about a millisecond.
- **Big Node and React suites.** Your code compiles once for the whole run.
- **Quick checks while you work.** `--changed` runs only the tests your edit can break.
- **Flaky tests.** It remembers past runs and names the tests that pass and fail on the same code.
- **AI agents.** Claude Code can run your tests and search old logs through the MCP server.

## Benchmarks

These are for the test runner. In the first project, 1,616 results are the same as in vitest, and one test still needs the real runtime.

| | Tests | vitest | Concorde | |
| --- | ---: | ---: | ---: | --- |
| A Cloudflare Worker with D1 | 1,617 | 206 s | 3.3 to 3.9 s | **over 50x faster** |
| jotai | 434 | 10.67 s | 3.16 s | **3.4x faster** |
| hono | 5,889 | 9.10 s | 5.24 s | **1.7x faster** |
| redux | 82 | 1.04 s | 0.62 s | **1.7x faster** |
| zustand | 298 | 2.78 s | 1.92 s | **1.4x faster** |

<sub>The Worker is a private project, timed on a Mac against its own CI command. The rest ran on Linux. The gap is biggest when tests hit a database or wait on timers. On small suites it shrinks, and vitest with `--no-isolate` beats us on zustand. <a href="docs/operations/01_benchmarks.md">Every number, and how we got it</a>.</sub>

## Can you trust a pass?

We checked. We broke hono, jotai and zustand on purpose, and vitest failed 893 tests in the files Concorde runs. Concorde failed the same 893.

When a file fails, it runs again in real vitest, and vitest's answer is the one you see.

## Commands

| Goal | Example |
| --- | --- |
| Run every test | `ffci-test.ts` |
| Run the files with "cart" in their path | `ffci-test.ts cart` |
| Run only what you changed | `ffci-test.ts --changed` |
| Get coverage | `ffci-test.ts --coverage` |
| Split the run over three machines | `ffci-test.ts --shard 1/3` |
| Run all of CI | `ffci.ts` |
| Find flaky and slow tests | `ffci-history.ts` |

`ffci.ts` needs a short [`ffci.json`](docs/user/ci-steps.md) that lists your steps.

**Claude Code**

```sh
claude mcp add concorde -- node --no-warnings /path/to/concorde/apps/mcp/src/ffci-mcp.ts /path/to/your-project
```

## Good to know

It's new, and it has gaps:

- **Job machines need a sandbox host**, the program that makes virtual machines. Concorde doesn't include one yet.
- **The build cache** follows each tool's published interface, but we haven't run it with the tools themselves.
- **Worker tests run in Node**, not in Cloudflare's own runtime. Keep one real vitest run before you deploy.
- **Service bindings, workflows and WebSockets** don't work yet. [What does](docs/user/cloudflare-workers.md).
- **Files that use `vi.mock`** go straight to vitest, so they don't get faster.
- **Jest and vitest's browser mode** aren't supported.
- **Next.js** is untested.
- **If your config has something Concorde doesn't know**, it stops and tells you.

## Contributing

Found a test where Concorde and vitest disagree? That's the best bug report you can send. [How to help](CONTRIBUTING.md) · [How it works](docs/internals/01_architecture.md)

**Why it exists:** CI on one of our projects took almost six minutes. We got tired of waiting.
