# Contributing

Bug reports, small test cases and pull requests are all welcome.

## Report a bug

The best thing you can send is a test where Concorde and vitest disagree. Open an
issue with:

- the smallest test file that shows it
- your versions of vitest and Node
- the output of [`ffci-compare.ts`](docs/user/getting-started.md#check-it-against-vitest)

For a security problem, follow [SECURITY.md](SECURITY.md) instead.

## Change the code

[Development](docs/operations/00_development.md) gets you set up. It takes a clone
and Node 26.

Is it a small fix? Just send it. For a new binding, a new option or another test
runner, open an issue first, so you don't build something we can't take.

## Pull requests

- Keep it to one change.
- Say what was wrong, what you ran and what you saw.
- Add a test if the bug could come back without anyone noticing.
- If it's about speed, show times from before and after, taken in turns.
- Don't add packages. The TypeScript code has none, and the few Rust crates are there
  because we'd get HTTP wrong on our own.

The code rules are in [AGENTS.md](AGENTS.md), and CI checks most of them.
