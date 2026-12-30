# Security

## Report a problem

Please don't open a public issue. Use
[GitHub's private form](https://github.com/hirargb/concorde/security/advisories/new)
and tell us how to reproduce it. We'll answer there.

## What to expect from Concorde

- **It's not a sandbox.** Your tests run with your rights, as they do in vitest.
- **`ffci.json` contains shell commands.** Read it before you run `ffci.ts` in a
  project you don't know.
- **The agent server stays in one project.** If an agent can get out of it, or get
  a shell through an argument, that's a security bug.
- **Each GitHub job gets its own machine.** If a job can reach the next one, or read
  the tokens of `concorde runners`, that's a security bug. Keeping a job away from your
  network is the work of [your sandbox host](docs/user/job-machines.md#the-sandbox-host).
- **The cache server needs a token for everything.** If the read token can write,
  if a path leaves the cache folder, or if a finished entry changes, that's a
  security bug. Bazel's action results are the exception, because they may change.
- **The cache server doesn't encrypt.** Keep it on `127.0.0.1`, or put a proxy with
  TLS in front.
- **Nothing reaches `main` without a pull request.** The tests must pass first, and
  the workflows only use GitHub's own actions, pinned by commit.
- **The review apps have write access.** CodeRabbit and Macroscope ask for it, and
  GitHub can't give them less. They can't push to `main` or report a required check,
  but they could merge a pull request that passed. Our settings for them turn off
  approvals.
- **Nobody outside the project has audited it.**
