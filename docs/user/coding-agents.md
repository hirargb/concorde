# Coding agents

Concorde has a server for the Model Context Protocol. In Claude Code:

```sh
claude mcp add concorde -- node --no-warnings /path/to/concorde/apps/mcp/src/ffci-mcp.ts /path/to/your/project
```

| Tool | What the agent can do |
| --- | --- |
| `run_tests` | Run all tests, some files, or only the tests a change affects |
| `run_steps` | Run the steps of `ffci.json` |
| `show_history` | See the last runs, the flaky tests and the slowest files |
| `search_logs` | Find a text in the output of earlier runs |

The project is fixed when the server starts. The agent cannot choose another folder or pass its own options.

`run_steps` runs every command in `ffci.json`, including the ones in `before`. If the agent can also edit that file, it can run any
command.
