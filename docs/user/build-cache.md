# Share a build cache

Nx, Turborepo and Bazel can reuse work from another machine if you give them a
cache. This is a small one you run yourself.

**It's early.** We tested it against each tool's published interface, not with the
tools themselves. Try it on a small project first.

## Build it

You need [Rust](https://rustup.rs).

```sh
git clone https://github.com/hirargb/concorde
cd concorde
cargo build --release --locked
```

You get one file, `target/release/concorde`. Copy it anywhere, the server doesn't
need Rust or Node.

## Start it

```sh
FFCI_CACHE_TOKEN=$(openssl rand -hex 32) concorde cache files
```

Look for `The cache is at http://127.0.0.1:7650`. The entries go to the folder `files`. In real use, keep the token
somewhere safe, because every client needs it.

## Connect your tool

**Nx**

```sh
export NX_SELF_HOSTED_REMOTE_CACHE_SERVER=http://127.0.0.1:7650
export NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN=<token>
```

**Turborepo**, where the team can be any name

```sh
export TURBO_API=http://127.0.0.1:7650
export TURBO_TOKEN=<token>
export TURBO_TEAM=team
```

**Bazel**, in `.bazelrc`

```
build --remote_cache=http://127.0.0.1:7650/bazel/v1
build --remote_header="Authorization=Bearer <token>"
```

## Protect it from pull requests

Someone who can write to your cache can put a bad build in it. Set
`FFCI_CACHE_READ_TOKEN` to a second token and give pull requests that one. It can
only read.

## Open it to other machines

Add `--host 0.0.0.0`, and put a proxy with TLS in front. Without the proxy, the
token crosses your network in plain text.

## Keep it small

At 20 GB it deletes whatever nobody used for longest. Change the size with
`--max-gb 50`.
