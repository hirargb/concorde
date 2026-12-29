# Run GitHub jobs on your own server

Each job gets a new virtual machine, and the machine is deleted when the job ends.
You change one line in your workflow. The language and the tools of your project
don't matter.

**It's early.** One real GitHub job has run through it, on a stand-in host without
virtual machines. Try it on a private repository first.

## What you need

- The `concorde` program. [Building it](build-cache.md#build-it) takes one command.
- A [sandbox host](#the-sandbox-host): the program on your server that makes the
  virtual machines. Concorde doesn't include one yet.
- A GitHub token that can manage the runners of your repository. A fine-grained
  token needs **Administration: read and write**.

## Start it

Write `runners.json`:

```json
{
  "repositories": [{ "repository": "octo/website", "machines": 2 }]
}
```

Set `FFCI_GITHUB_TOKEN` and `FFCI_SANDBOX_TOKEN`, then run:

```sh
concorde runners runners.json
```

Look for `waits for a job`. Two machines are now ready before anyone pushes.

## Use it in a workflow

```yaml
runs-on: concorde
```

When a job ends, you see its name and result. The next machine starts by itself.

## Find an old job

Everything is in `concorde-runners`, next to your settings:

- `jobs.jsonl` has a line for each job.
- `logs/` has the output of GitHub's runner for each machine. The output of your
  steps is on GitHub, as always.

## Stop it

Ctrl+C stops the program, and running jobs go on. Start it again and it picks them
up. To delete every machine, even one with a job:

```sh
concorde runners runners.json --remove
```

## Settings

| Name | Default | What it is |
|---|---|---|
| `repositories` | none | The repositories, and how many machines wait for each |
| `labels` | `["concorde"]` | What you write after `runs-on` |
| `sandboxUrl` | `http://127.0.0.1:7070` | The address of the sandbox host |
| `githubUrl` | `https://api.github.com` | Change it for GitHub Enterprise |
| `directory` | `concorde-runners` | Where the records and logs go |

## Before you use it on a public repository

Anyone can open a pull request, and its code runs on your server. A machine keeps
that code away from the next job, but only your sandbox host can keep it away from
your network. Block private addresses there first.

## The sandbox host

Any program works if it answers these calls with a bearer token:

| Call | What it does |
|---|---|
| `POST /v1/sandboxes` with `{"id"}` | Makes a machine with this id and answers when it runs |
| `POST /v1/sandboxes/<id>/exec` with `{"command", "timeout_s"}` | Runs a command and gives `exit_code`, `stdout` and `stderr` |
| `PUT` and `GET /v1/sandboxes/<id>/files?path=` | Writes or reads a file |
| `DELETE /v1/sandboxes/<id>` | Deletes the machine, and answers 404 when it doesn't exist |

Check yours before you trust it with a job. These tests make a few machines on it
and delete them:

```sh
cd concorde
export FFCI_SANDBOX_URL=http://127.0.0.1:7070 FFCI_SANDBOX_TOKEN=<token>
cargo test --locked -p runners --test sandbox -- --include-ignored
```

They also check that a machine can run Docker, and that it can't reach your private
network.

An id is `sbx_` and 16 hex digits. The machine needs Linux, bash, curl and tar, and
the commands must not run as root.
