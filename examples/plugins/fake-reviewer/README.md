# Fake reviewer agent (example plugin)

A minimal agent plugin. It registers a new selectable agent command, **Fake
reviewer (demo)**, that runs the deterministic fake agent bundled in this
folder (`agent.mjs`):

```json
{
  "type": "agent",
  "agent": {
    "name": "Fake reviewer (demo)",
    "command": "node \"{pluginDir}/agent.mjs\" {prompt}"
  }
}
```

Install it from the repository root:

```bash
pnpm berth plugins install examples/plugins/fake-reviewer
```

After installation, restart or refresh the dashboard. **Fake reviewer (demo)**
appears in the agent picker as `plugin:fake-reviewer`. Berth replaces
`{pluginDir}` with the installed plugin folder, so the command works from any
worktree and any working directory.

Every agent command must contain `{prompt}`. Berth replaces it with a
shell-quoted version of the task, so task text is passed as data and is not
evaluated as shell syntax. Agent plugins are validated on load: missing names,
missing commands or a command without `{prompt}` are reported by
`berth plugins list`. To use another CLI agent through a plugin, set
`agent.command` to that CLI, for example `claude -p {prompt}` or
`codex exec {prompt}`.
