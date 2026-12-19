# Berth plan

Berth is a local-first workspace for running a fleet of CLI coding agents. Each agent works in its own git worktree. One local server owns state, processes, git, bots and the API. The web app, CLI, mobile PWA and Tauri shell are clients of that server.

## Shape

```
apps/web        React + Vite PWA dashboard
apps/cli        `berth` command line client (HTTP API + SSH tunnels)
apps/desktop    Tauri 2 shell that starts/opens the local server
packages/core   git/worktrees, diff parser, needs-input detection, cron, usage parsing, signatures
packages/server Fastify API, SQLite, agent runner, orchestrator, bots, automations, static web
examples        fake agent + example plugins
tests/e2e       Playwright flows, screenshots and demo recording
```

## Data and process model

- SQLite (`node:sqlite`, no native package) stores projects, workspaces, sessions, messages, output chunks, review notes, bots, automations, orchestrations, usage snapshots and settings.
- State lives in `BERTH_HOME` (default `~/.berth`). Worktrees live in `$BERTH_HOME/worktrees/<workspace-id>` and use branches named `berth/<workspace-id>`.
- The server spawns an agent through a shell command template. Task text is passed to the agent through an environment variable, and `{prompt}` is replaced with a shell-quoted reference to it, so task text is data, not shell syntax. Output is streamed over WebSocket and SSE and persisted to SQLite.
- A session keeps one process and one transcript. Chat and terminal tabs read the same session, so switching views does not reset state.
- Workspace states: `idle`, `working`, `needs_input`, `review`, `kept`, `dropped`.
- Needs-input rules: the markers `[berth:needs-input]` or `[berth:question]`, a line that is a question (ends with `?`, at least three words), the idle timeout with no output, a non-zero exit, or server restart while a process was running.
- Keep/merge and drop go through path guards: the worktree must be the exact expected path under `$BERTH_HOME/worktrees`, registered with git, and not a symlink escape.

## Vertical slices

1. Scaffold, core utilities and git worktrees; tests with real temp repos.
2. Server: DB, projects, workspaces, sessions, fake-agent runner, SSE/WebSocket, keep/drop; API tests.
3. Web: workspace shell, chat, terminal, diff, files, browser panel, review, themes, responsive/PWA.
4. CLI, orchestration, bots, automations, usage, integrations, machines, plugins.
5. Tauri shell, CI, Playwright e2e, demo recording, screenshots, docs.
6. Audit rounds and final QC.

## Rules

- Fake agents and fake signed webhook payloads in tests; live tokens are optional.
- Never show invented usage numbers. No parsed data means "Unknown".
- Loopback by default. A non-loopback bind requires a bearer token.
- Every external text or HTML insert is escaped. Commands use argv arrays, never an interpolated shell string except the user's explicit command template.
