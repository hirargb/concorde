# A build cache for Nx, Turborepo and Bazel

```sh
FFCI_CACHE_TOKEN=<secret> node --no-warnings concorde/apps/cache-server/src/ffci-cache.ts ./cache
```

Start it with an empty folder and a secret of at least 32 characters. It listens on port 7650 of this machine.

| Tool | Settings |
| --- | --- |
| Nx | `NX_SELF_HOSTED_REMOTE_CACHE_SERVER=http://127.0.0.1:7650` and `NX_SELF_HOSTED_REMOTE_CACHE_ACCESS_TOKEN` |
| Turborepo | `TURBO_API=http://127.0.0.1:7650`, `TURBO_TOKEN`, and `TURBO_TEAM` with any name |
| Bazel | `--remote_cache=http://127.0.0.1:7650/bazel/v1` and `--remote_header="Authorization=Bearer <secret>"` |

Set `FFCI_CACHE_READ_TOKEN` to a second secret for jobs that may read the cache but not change it. Pull requests are the usual case.

To reach it from other machines, use `--host` and put a proxy with TLS in front. The server itself does not encrypt.

At 20 GB, or the size you set with `--max-gb`, it deletes the entries that nobody used for the longest time.

The tests follow the published interface of each tool. The tools themselves have not been run against it yet, so try it on a small
project first.
