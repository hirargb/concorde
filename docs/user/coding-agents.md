# Let a coding agent run your tests

Concorde comes with an MCP server. Add it to Claude Code:

```sh
claude mcp add concorde -- node --no-warnings /path/to/concorde/apps/mcp/src/ffci-mcp.ts /path/to/your-project
claude mcp get concorde
```

Use full paths, and look for `Connected`. Other MCP clients work too. Give them the
same `node` command.

## What the agent can do

| Tool | For |
| --- | --- |
| `run_tests` | All tests, a few files, or only what changed |
| `run_steps` | Every step in `ffci.json` |
| `show_history` | Recent runs, flaky tests, slow files |
| `search_logs` | A text in the output of old runs |

## What it can't do

It can't leave the project you named, and it can't add options of its own.

One thing to know: `run_steps` runs the commands in `ffci.json`. An agent that may
edit that file can make it run anything.
