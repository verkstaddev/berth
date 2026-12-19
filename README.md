# Berth

**Give every coding agent its own berth.** Berth is a local-first workspace for running a fleet of CLI coding agents in parallel git worktrees. Run Claude Code, Codex, or any command on your own subscription and your own machines, then watch, review, and steer the work from the desktop shell, a browser, or your phone.

[![CI](https://github.com/auzzybuilds/berth/actions/workflows/ci.yml/badge.svg)](https://github.com/auzzybuilds/berth/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node 24+](https://img.shields.io/badge/node-%3E%3D24-3c873a.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/vitest-442%20passing-2ea44f.svg)](#testing)
[![Playwright](https://img.shields.io/badge/playwright-16%20passing-2ea44f.svg)](#testing)

![Berth dashboard at desktop width with three agents: one working, one needing input, one ready for review](docs/screenshots/dashboard-desktop.png)

> **Demo media note:** the screenshots in `docs/screenshots/` and `docs/demo.mp4` were recorded with `pnpm demo` on an earlier UI revision. They show the same fake-agent flows; run `pnpm demo` to refresh them after UI changes. The design-mode pick confirmation and accessibility changes are newer than these recordings.

[Watch the short demo](docs/demo.mp4) · [Review view](docs/screenshots/review-desktop.png) · [Phone dashboard](docs/screenshots/dashboard-mobile.png) · [Phone workspace](docs/screenshots/workspace-mobile.png)

## What Berth is

One local server owns the state. It creates git worktrees, starts agent processes, streams output, stores everything in SQLite, and serves the API and web app. The CLI, browser UI, installable PWA and Tauri desktop shell are all clients of that server.

- **Your logins, your machine.** Agents run as normal CLI processes with your existing logins. Berth does not proxy model calls or ask for model API keys.
- **Parallel by default.** Every workspace gets its own worktree and its own `berth/` branch, so several agents can edit the same repository without stepping on each other.
- **Honest about what it knows.** Usage numbers appear only when an agent actually prints them; otherwise Berth shows Unknown.
- **One server, many screens.** Use the desktop app, a plain browser, or an installed phone PWA. Agents keep running on the server when the laptop sleeps.

## Features

### Workspaces and parallel worktrees

- Create a workspace from a git repository and an optional base branch.
- Each workspace gets a worktree under `$BERTH_HOME/worktrees/<id>` and a `berth/<id>` branch.
- **Keep & merge** merges into the base branch and removes the worktree. **Keep branch** leaves the branch for you to push. **Drop** removes the worktree and deletes the branch.
- Merge conflicts are detected and the merge is aborted cleanly; nothing is left half-merged.
- Path guards check the worktree is the exact expected folder, is registered with git, is not a symlink escape, and that branches use the `berth/` prefix. See [SECURITY.md](SECURITY.md).

### Chat plus raw terminal

- Run any CLI command as an agent. Chat and the raw terminal are two views of the same session: switching tabs does not reset state.
- Output streams live over WebSocket (terminal) and Server-Sent Events (fleet list, usage, notices).
- Chat, raw output, exit codes and review notes persist in SQLite using Node's built-in `node:sqlite` module. There is no native SQLite dependency to compile.
- Follow-up messages go to the running process's stdin when it is still alive; if the process exited, Berth starts a new run in the same session.

### Orchestration

- A coordinator agent reads the task, replies with a JSON plan of independent workers, and Berth starts each worker in its own worktree with its own session.
- When workers finish, a report with every worker's state, branch and summary is added to the coordinator chat. Review each worker diff and keep or drop each workspace.
- Use it from the dashboard (**Orchestrate a task**), the API (`POST /api/orchestrations`) or the CLI (`berth orchestrate`).

### Bots, schedules and triggers

- Webhook and API bots for **Slack**, **Linear**, **GitHub** and **generic** payloads. Signatures are verified before any work starts.
- Bot behavior lives in editable Markdown files: `SOUL.md` (how the bot works) and `MEMORY.md` (notes appended after runs). Edit them in the dashboard or directly in `$BERTH_HOME/bots/<bot id>/`.
- Bots can open a pull request when the agent finishes with changes. Without a GitHub token or GitHub remote, the run completes with an honest note instead of failing silently.
- **Schedules:** five-field cron, with a weekday-at-9 helper in the UI. Runs on server local time.
- **Triggers:** `pr_opened`, `check_failed` and generic webhook, with `{{summary}}` and `{{payload}}` template variables in prompts.

### Review AI output

- Per-file diff view with added, deleted, modified, renamed and binary handling.
- Click a changed line to leave a note. **Send notes to agent** delivers them as focused feedback in the same session.
- **Draft commit & PR** builds deterministic commit and pull request text from the diff; edit or copy it.
- When a workspace is linked to a PR, **Send failing checks** and **Send PR comments** fetch that feedback and hand it to the agent.

### Split panes, tabs and previews

- Tabs and resizable split panes for **Chat**, **Terminal**, **Diff**, **Files** and **Browser**. Layouts are remembered per workspace in the browser.
- Quick open (`Ctrl+K` / `Cmd+K`) jumps to any workspace or action.
- Drag files or images from the Files tab into an agent prompt, or drop files from your computer; attachments are stored under `$BERTH_HOME/attachments`.
- Preview Markdown, images, PDFs and source files inside the Files tab.
- **Browser panel and design mode:** preview a local dev server through the server proxy, turn on design mode, click an element, then confirm the pick so its selector, HTML and computed styles are added to the agent prompt.

### Run anywhere

- The server binds to `127.0.0.1` by default. Set `BERTH_TOKEN` to require a bearer token on the API, SSE and WebSocket routes. The design-mode helper is public because it contains no secrets; each preview load gets a random token that ties messages to that load.
- Binding to a non-loopback address without a token is refused.
- **Remote URL:** connect the web UI to any reachable Berth server from **Machines** or Quick open.
- **SSH pairing:** `berth pair work ssh://you@host` opens an SSH tunnel, and `berth machines` lists paired machines. `berth --machine work status` runs a command against a paired machine. `berth --machine work open` works for URL machines; for SSH machines, start a tunnel (`ssh -N -L 4317:127.0.0.1:4317 <target>`) and open `http://127.0.0.1:4317/` yourself, or use `berth --url <url> status`.
- Every workspace shows the machine/connection it runs on. A Berth workspace's `machine` field is `local` on its own server; the UI label shows the connection you are viewing it through.

### Mobile PWA

- Installable responsive web app with a web manifest, PNG icons (including maskable), and a service worker that caches the app shell and shows an offline page. API, WebSocket and event streams are never cached.
- At phone width the sidebar becomes a drawer, panes stack vertically, and the composer stays reachable.
- When a workspace enters **Needs you**, Berth updates the app badge (where the browser supports it) and shows a browser notification if you allow alerts.
- Reply in chat from the phone; the same session continues on the server.

### GitHub and Linear panels

- With a GitHub or Linear token saved in Settings, **Issues & PRs** lists open issues and pull requests for every project whose origin remote points at GitHub (`/repos/{owner}/{repo}/issues` and `/repos/{owner}/{repo}/pulls`), plus Linear issues.
- Start a workspace from any item; the issue or PR text and link become the task, and the matching project is preselected when there is one.
- Without a token, every panel shows a clear empty state and nothing is fetched.

### CLI

`pnpm berth <command>` (or install the `berth` binary from `apps/cli`) exposes the app from a terminal:

| Area | Commands |
| --- | --- |
| Server | `serve`, `up`, `status`, `doctor [--cleanup]`, `cleanup` |
| Workspaces | `workspace create`, `list`, `show`, `run`, `diff`, `keep`, `drop`, `stop` |
| Agents | `worker start` |
| Orchestration | `orchestrate` |
| Review | `notes`, `note`, `send-notes`, `drafts`, `feedback`, `pr` |
| Settings and usage | `settings show`, `settings tokens`, `usage` |
| Bots | `bot list`, `create`, `pause`, `resume`, `delete`, `run`, `files`, `write` |
| Automations | `schedule add`, `schedule list`, `trigger add`, `trigger list`, `automation run`, `automation remove` |
| Remote | `pair`, `unpair`, `machines`, `--machine <name>` |
| Misc | `open [--print-url]`, `plugins list`, `plugins install <folder>`, `themes` |

Most commands accept `--json`. `berth open` opens the dashboard in your browser; `--print-url` prints the URL instead. Run `pnpm berth --help` for flags. Prefer the `BERTH_TOKEN` environment variable for `serve`; `serve --token` and `pair --token` put the value in shell history and process listings, so use them only on a trusted machine and clear shell history if needed.

### Usage and accounts

- Berth parses usage and rate-limit numbers only from lines an agent actually prints. Supported forms include:
  - `[berth:usage] {"metric":"tokens","used":1200,"limit":5000,"unit":"tokens","resetsAt":"2030-01-01T00:00:00Z"}`
  - `usage: 42/100 requests (resets at 2030-01-01T00:00:00Z)`
  - `rate limit: 40/100` / `tokens used: 12,345` / `token usage: total=12345`
- The Usage panel shows a progress bar and percent when a limit is known, the reset time when one is reported, and **Unknown** when there is nothing to show. Berth never estimates numbers.

### Plugins and themes

- Plugins live in `$BERTH_HOME/plugins/<folder>/manifest.json` and are validated on load. Bad plugins are reported, not fatal.
- Two example plugins are included:
  - `examples/plugins/north-star-theme` — a third theme, **North Star**, added to the built-in **Harbor** (dark) and **Daylight** (light) themes.
  - `examples/plugins/fake-reviewer` — bundles the deterministic fake agent and registers it as a selectable agent command (`plugin:fake-reviewer`). Agent plugin commands can use `{pluginDir}` to reach files in their own plugin folder.
- Install examples from the repo root: `pnpm berth plugins install examples/plugins/north-star-theme`.

## Screenshots

| Dashboard (desktop) | Review with line note |
| --- | --- |
| ![Desktop dashboard](docs/screenshots/dashboard-desktop.png) | ![Diff review with an inline note](docs/screenshots/review-desktop.png) |

| Workspace chat | After keep and merge |
| --- | --- |
| ![Workspace chat with review feedback sent back to the agent](docs/screenshots/workspace-desktop.png) | ![Dashboard after merging a workspace](docs/screenshots/dashboard-after-merge.png) |

| Dashboard (phone) | Workspace (phone) |
| --- | --- |
| ![Phone width dashboard](docs/screenshots/dashboard-mobile.png) | ![Phone width workspace](docs/screenshots/workspace-mobile.png) |

The screenshots and [docs/demo.mp4](docs/demo.mp4) are recorded by `pnpm demo` using a fake fleet of three agents. The demo shows the dashboard, a diff with a line note sent back to the agent, a needs-you reply, and a keep-and-merge.

## Quick start

Requirements:

- **Node.js 24+** (the server uses the built-in `node:sqlite`)
- **pnpm 9.15.4** (`corepack enable` uses the version pinned in `package.json`)
- **git**
- A modern browser. For the desktop shell only, see [apps/desktop/README.md](apps/desktop/README.md).

```bash
pnpm install
pnpm build
pnpm start
```

Open [http://127.0.0.1:4317](http://127.0.0.1:4317). The data folder defaults to `~/.berth`; set `BERTH_HOME` to use another folder.

1. Click **New workspace**, choose **+ Add a repository by path…** and enter a local git repository. The repository must have at least one commit.
2. Leave **Agent command** on **Fake agent (demo)** for a no-model walkthrough, or pick **Claude Code** / **Codex** if those CLIs are installed.
3. The task text is passed to the agent's command through `{prompt}`. For real agents, check the seeded commands in **Settings → Agent commands** and edit them to match your CLI version, or add any command that takes `{prompt}` (for example `my-agent --print {prompt}`).

Seeded commands:

| Agent | Command |
| --- | --- |
| Fake agent (demo) | `node examples/agents/fake-agent.mjs {prompt}` |
| Claude Code | `claude -p {prompt} --permission-mode acceptEdits` |
| Codex | `codex exec {prompt}` |

The fake agent needs only Node. It is deterministic and never calls a model or network. Tokens in the prompt pick a behavior:

| Token | Behavior |
| --- | --- |
| `[file=path] [content=text]` | Write a file relative to the worktree (repeated tokens write several files) |
| `[slow=ms]` or `[slow]` | Pause between steps and print progress lines |
| `[sleep=ms]` | Go quiet for a while (useful for idle-timeout tests) |
| `[ask]` / `[question]` | Print a `[berth:needs-input]` marker / a question and exit |
| `[fail]` | Exit with code 3 |
| `[nochange]` | Finish without changing files |
| `[usage]` | Print supported usage lines |
| `[commit]` | Commit the changes it made |
| `[interactive]` | Stay alive and accept follow-up lines on stdin until `exit` |
| `[workers=N]` | Used by the coordinator prompt to plan N workers |

Example with the CLI:

```bash
pnpm berth workspace create --repo /path/to/your/repo --title "First task" \
  --task "Add a hello file [file=hello.txt] [content=Hello]" --start --json
pnpm berth workspace list
pnpm berth workspace diff <workspace-id>
pnpm berth workspace keep <workspace-id>          # merges into the base branch
pnpm berth workspace keep <workspace-id> --branch # keeps the branch without merging
```

## Configuration

Environment variables (all optional):

| Variable | Default | Purpose |
| --- | --- | --- |
| `BERTH_HOME` | `~/.berth` | Data folder: SQLite DB, worktrees, bots, plugins, attachments, pairing file |
| `BERTH_PORT` | `4317` | Server port |
| `BERTH_HOST` | `127.0.0.1` | Bind address. Non-loopback requires `BERTH_TOKEN` |
| `BERTH_TOKEN` | empty | Bearer token required on API, SSE and WebSocket routes (the public design-mode helper uses a per-load token instead) |
| `BERTH_CORS_ORIGINS` | empty | Comma-separated browser origins allowed to call the API across origins. Same-origin always works; unlisted origins get 403 |
| `BERTH_ALLOWED_HOSTS` | empty | Extra comma-separated hostnames allowed in the `Host` header for API and WebSocket requests. `localhost`, IP literals and `BERTH_ALLOWED_HOSTS` are trusted; other hostnames are refused to stop DNS-rebinding pages from reaching the API. |
| `BERTH_TRUST_PROXY` | `0` | Set to `1` only behind a TLS-terminating reverse proxy so `X-Forwarded-Proto` is trusted for same-origin checks |
| `BERTH_IDLE_TIMEOUT_SEC` | `120` | No-output seconds before a workspace becomes **Needs you**; `0` disables |
| `GITHUB_TOKEN` / `LINEAR_TOKEN` | empty | Optional fallback for tokens saved in Settings |
| `BERTH_GITHUB_API_URL` | `https://api.github.com` | Override for tests or GitHub Enterprise |
| `BERTH_LINEAR_API_URL` | `https://api.linear.app/graphql` | Override for tests |
| `BERTH_URL` | empty | CLI target URL (also `--url`); overrides pairing/local discovery |

Tokens can also be saved in **Settings** and stored in the local SQLite database. Settings returns only whether a token is configured, never the token itself.

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    Web["Web app / PWA<br/>(React + Vite)"]
    Desktop["Desktop shell<br/>(Tauri 2)"]
    CLI["CLI<br/>(berth)"]
    Hooks["Slack · Linear · GitHub<br/>webhooks"]
  end

  Desktop -->|"starts if needed, then opens"| Server
  Web -->|"HTTP, SSE, WebSocket"| Server
  CLI -->|"HTTP (+ SSH tunnel)"| Server
  Hooks -->|"signed POST"| Server

  subgraph Server["Local Berth server (Fastify, Node 24)"]
    API["REST API, SSE /api/events<br/>WebSocket /ws"]
    Services["Workspace · Session · Orchestrator<br/>Bots · Automations · Integrations"]
    Runner["Agent runner<br/>(one process per session)"]
    Store["SQLite via node:sqlite"]
    API --> Services --> Store
    Services --> Runner
  end

  Runner -->|"spawn shell command"| Agents["CLI agents<br/>(Claude Code, Codex, fake agent, …)"]
  Agents -->|"files and git"| Worktrees["Worktrees<br/>$BERTH_HOME/worktrees/<id><br/>branches berth/<id>"]
  Services -->|"git operations / argv arrays"| Repos["Your git repositories"]
  Bots["Bots · schedules · triggers"] --> Services
  Services --- Bots
```

- **One process per session.** The runner spawns the configured command with the task in `BERTH_PROMPT`/`BERTH_TASK` and substitutes `{prompt}` with a shell-quoted value. Stdout and stderr are merged, streamed, persisted as chunks and saved as the assistant message.
- **Session state.** Workspaces move through `idle → working → needs_input → review → kept|dropped`. Markers, the question heuristic, the idle timeout, a non-zero exit and a startup reconcile can all move a run to **Needs you**.
- **SQLite.** Tables cover projects, workspaces, sessions, messages, output chunks, review notes, bots, bot runs, automations, automation runs, orchestrations, workers, usage snapshots and settings.
- **Web app.** React 19 + Vite, a small custom Markdown renderer with HTML escaping, and xterm.js for the raw terminal. The server embeds the built files from `apps/web/dist`.
- **Desktop shell.** Tauri 2 window that probes the local server, starts it if needed, remembers the child and stops it on exit only if it started it. See [apps/desktop/README.md](apps/desktop/README.md).

Repository layout:

```
packages/core     pure helpers: git worktrees, diff parser, shell quoting, detection, usage, cron, signatures, plugins
packages/server   Fastify API, SQLite store, agent runner, workspaces, orchestrator, bots, automations, integrations
apps/web          React PWA dashboard
apps/cli          berth CLI
apps/desktop      optional Tauri 2 shell
examples          fake agent and two example plugins
tests/e2e         Playwright tests, fixtures and the demo recorder
scripts           benchmark script
docs              plan, benchmark numbers, screenshots and demo video
```

## Security notes

Full details and reporting instructions are in [SECURITY.md](SECURITY.md).

- **Local-first.** Loopback bind by default; non-loopback without `BERTH_TOKEN` is refused by configuration.
- **Bearer token.** Timing-safe comparison for API, SSE and WebSocket routes. Tokens are never embedded in served HTML/JS. The public design-mode helper carries no secrets and is bound to one preview load by a random per-load token.
- **No wildcard CORS.** Same-origin requests work out of the box. A browser origin that is not the server's own origin gets 403 unless it is listed in `BERTH_CORS_ORIGINS`, so a random website cannot drive a local server or add agent commands. Allowed cross-origin calls still need the bearer token when one is set.
- **Browser preview is local-only.** The preview proxy fetches only loopback or private-network targets, rejects credentials in URLs, and re-checks every redirect. Link-local metadata addresses and public IPs are refused.
- **Webhook signatures.** GitHub (`X-Hub-Signature-256`), Slack (`v0` with replay window), Linear (`linear-signature`) and generic (`X-Berth-Signature`) are verified with timing-safe comparisons before work starts. A generic webhook for a bot accepts a signature made with the bot's secret or with a generic-webhook trigger's own signing secret.
- **No shell injection from task text.** Agent commands are shell templates, but `{prompt}` is replaced with a shell-quoted value in an environment variable; task text, paths, notes and webhook fields are never concatenated into a command line. Git calls use argument arrays, never string commands.
- **Worktree path guards.** Worktree paths are canonicalized and must be inside the expected worktree root, registered with git, and on a `berth/` branch. Drop and merge refuse anything else.
- **Token handling.** GitHub/Linear tokens are stored locally, never returned by the API, and stripped from agent child environments along with `BERTH_TOKEN`.
- **Browser preview.** URLs are fetched by the server and rendered in a sandboxed iframe without same-origin access. Design mode is off until you turn it on. Because the previewed page is untrusted, every pick is held for your confirmation before it reaches the prompt; a script in the page can suggest a pick but cannot insert text without your click.

## Testing

```bash
pnpm typecheck
pnpm lint
pnpm build
pnpm test          # 442 Vitest tests in 17 files
pnpm test:e2e      # 16 Playwright tests (run pnpm build first)
pnpm demo          # records docs/demo.mp4 and refreshes screenshots
pnpm benchmark     # writes docs/BENCHMARKS.md
```

- **Vitest (442 tests):** core helpers and real temporary git repositories (39 git tests), server API and lifecycle with a fake agent and temp `BERTH_HOME`, bots and automations with fake signed payloads, integrations against local mock GitHub/Linear HTTP servers, auth, streams, usage, machines, plugins, doctor; CLI tests against a real in-process server; web tests for formatting, layout operations, Markdown escaping/XSS safety, themes and design-pick formatting.
- **Playwright (16 tests):** starting an agent from the UI and watching output live, needs-you alert and reply, idle timeout, diff with line note sent back to the agent, drafts, file previews, terminal sharing the session, design mode pick confirmed into the chat prompt, keep branch, keep and merge, drop, orchestration report, bots and automations, integrations/settings/machines empty states, usage, auth gate, phone-width flows, PWA manifest/service worker/icons, and screenshot capture.
- Tests use real temporary git repos, temporary data folders and the deterministic fake agent. No live tokens, SSH connections or external network calls are needed.
- CI (`.github/workflows/ci.yml`) runs typecheck, lint, build and tests; `cargo check` for the Tauri shell on Ubuntu 24.04 with the required system packages; and Playwright on Chromium.

## Measured numbers

From `pnpm benchmark` on a shared Linux cloud container (Node v24.22.1, 4 vCPU): see [docs/BENCHMARKS.md](docs/BENCHMARKS.md) for notes and the exact method.

| Measurement | Result |
| --- | --- |
| Cold server start (SQLite + HTTP bind), median of 5 | 32 ms (range 28.7–92.6 ms) |
| `GET /api/workspaces` with 10 idle workspaces, 200 requests | median 48.8 ms, p95 88.5 ms |
| Fleet of 8 fake agents at once, create to all in review | 872.9 ms total, 109.1 ms per workspace |
| `GET /api/workspaces/:id/diff` for a 10-file added diff, 30 requests | median 56.3 ms, p95 79 ms |
| Web app JavaScript bundle (index-BH7BtvEe.js) | 630 KB raw, 174.8 KB gzip |
| Web app CSS bundle (index-CmCN0IKv.css) | 55.3 KB raw, 11.5 KB gzip |

These are rough figures from one shared VM, not tuned benchmarks. Re-run the script on your own hardware for numbers that apply to you.

## Limitations

- **No PTY.** The terminal is a raw view of the same pipes as chat, with input sent to the process's stdin. Full-screen terminal UIs (vim, htop, password prompts that require a TTY) do not work properly. Use a real terminal for those.
- **One process per session.** Agent CLIs that exit after one task need a new process for each follow-up, which Berth handles by starting a new run in the same session. Long-lived interactive CLIs keep receiving stdin while alive.
- **Single user.** There are no accounts, roles or per-workspace permissions: anyone with the bearer token has full control. Keep it on loopback or behind a private network, SSH tunnel or TLS proxy.
- **Notifications are foreground-only.** The badge and browser notifications fire while the app or installed PWA is open or resumed. There is no Web Push/APNs background push service.
- **Remote web UI is direct.** A browser connecting to a remote Berth URL talks to it directly over HTTP; the remote server must be reachable from that device and serve HTTPS in front (a reverse proxy works). Because cross-origin requests are closed by default, the remote server must list the dashboard's origin in `BERTH_CORS_ORIGINS` for the in-app **Machines → Connect** flow (or open the remote server's own URL directly, which is same-origin). Behind a TLS-terminating reverse proxy, set `BERTH_TRUST_PROXY=1` on the server so its HTTPS origin is recognized as same-origin. SSH pairing is available from the CLI.
- **Bots are webhook endpoints, not full marketplace apps.** Slack, Linear and GitHub payload handling covers mentions, slash commands, issue/comment events, PR opened and failing checks, and signature checks. There is no OAuth installation flow, interactive Slack reply UI or full API coverage of every event type. Bot SOUL/MEMORY files are included in prompts as text instructions; Berth does not enforce what the agent does with them.
- **Auto-PR requires setup.** Opening a PR needs a GitHub token in Settings (or `GITHUB_TOKEN`) and a GitHub `origin` remote. Otherwise bot runs finish with a note and keep the workspace for review.
- **Usage parsing is best-effort and literal.** Only the documented line formats are recognized. If an agent changes its output format or prints nothing, Berth shows Unknown. Berth does not compute account-wide spend.
- **Orchestrator depends on the agent.** The coordinator must return the requested JSON plan. Real agents usually comply with the prompt, but Berth validates and reports failures rather than guessing a plan.
- **Web bundle is not code-split.** React, xterm and the UI ship as one ~630 KB bundle (~175 KB gzip).
- **Workspace list cost grows with active workspaces.** Each list request computes a diff summary for every active workspace (~40 ms median with 10 idle workspaces in the shared VM above).
- **Desktop shell is checked, not shipped.** CI runs `cargo check`; there are no signed installers, notarization, auto-update, or installed-desktop end-to-end tests. The app also runs fine in a plain browser without the shell.
- **Platform testing.** Automated tests run on Linux. macOS and Windows are expected to work (the shell helpers handle PowerShell, git calls use argv arrays, Windows process tree killing uses `taskkill`), but are not covered by CI in this release.
- **No database migrations yet.** The SQLite schema is created on first start for version 0.1.0; there is no migration framework for older databases.
- **No model calls.** Berth never talks to an LLM itself; everything comes from the CLI agent you configure.

## Desktop shell

`apps/desktop` is a Tauri 2 wrapper that opens the shared server URL and starts the local server (`berth` binary or `node apps/cli/dist/bin.js serve`) only when nothing is listening on loopback. Build and check instructions, system packages and environment variables are in [apps/desktop/README.md](apps/desktop/README.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, test expectations and style. Participation is covered by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Security reports go through [SECURITY.md](SECURITY.md). Changes are recorded in [CHANGELOG.md](CHANGELOG.md).

## License

MIT © 2026 auzzybuilds. See [LICENSE](LICENSE).
