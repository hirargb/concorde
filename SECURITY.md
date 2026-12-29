# Security

Report a vulnerability in private, with
[GitHub's report form](https://github.com/hirargb/concorde/security/advisories/new). Please do not open a public issue for it.

## What to expect from each part

- **The test runner is not a sandbox.** It runs the code of your project with your rights, as vitest does.
- **The steps of `ffci.json` are shell commands.** Read that file before you run Concorde on a project you do not know.
- **The server for coding agents** serves one project over stdin and stdout. An agent cannot choose another folder or reach a shell
  through its arguments. A way around this is a vulnerability.
- **The cache server** needs a token for every request, and the read token must never write. A path that leaves the cache folder, or an
  entry that changes after it was written, is a vulnerability. The action results of Bazel may change. It has no encryption of its own.

Concorde has had no external security audit.
