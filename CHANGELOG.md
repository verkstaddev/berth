# Changelog

All notable changes to Berth are recorded here. The project follows
[Semantic Versioning](https://semver.org/) once it reaches 1.0.

## Unreleased

- CLI: `bot pause`, `bot resume`, `bot delete`, `workspace notes`, `workspace note`, `workspace send-notes`, `workspace drafts`, `workspace feedback`, `workspace pr`, `settings show`, `settings tokens`, and `usage`.
- Design mode now uses a per-preview-load token and holds each pick for explicit confirmation, because previewed pages are untrusted.
- Security: GitHub push tokens are passed through git environment config instead of argv; plugin install is atomic and rejects symbolic links; doctor cleanup skips temporary merge worktrees while a keep or drop is running; bot webhook bodies are limited to 1 MB; `/design-mode.js` sends `nosniff` and `Referrer-Policy`; PDF previews are sandboxed.
- Reliability: SSE and WebSocket output apply backpressure limits; bot `MEMORY.md` appends respect the 100 KB cap; `ModalShell` keeps focus stable across parent re-renders; attachment and preview names handle Windows paths.
- Docs: test count, benchmark bundle figures, CLI tables, security notes, and audit rounds 12-20.

## [0.1.0] - 2026-12-19

First public release.

### Added

- **Workspaces and worktrees.** Create a workspace from a git repository and
  optional base branch. Each one gets its own worktree under
  `$BERTH_HOME/worktrees` and a `berth/` branch. Keep and merge, keep the
  branch, or drop it; path, registration and branch-prefix guards protect the
  repository.
- **Chat and raw terminal.** Any CLI command can be an agent. Chat and raw
  terminal share one persisted session, output streams over WebSocket and SSE,
  and history is stored in SQLite through Node's built-in `node:sqlite`.
- **Needs-you detection.** Markers (`[berth:needs-input]`, `[berth:question]`),
  a question heuristic, an idle timeout, a non-zero exit, or a server restart
  during a run move a workspace to `needs_input`.
- **Orchestration.** A coordinator agent returns a JSON worker plan, Berth
  starts each worker in its own worktree, waits for all of them and appends a
  report with branches and summaries to the coordinator chat. Available in the
  dashboard, API and CLI.
- **Bots and automations.** Slack, Linear, GitHub and generic webhook bots with
  signature verification, editable `SOUL.md` and `MEMORY.md` files, optional
  automatic pull requests, five-field cron schedules, and `pr_opened`,
  `check_failed` and generic webhook triggers.
- **Review workflow.** Per-file diff view, notes on exact lines that can be
  sent back to the agent, deterministic commit and PR drafts, and sending
  failing checks or PR comments back to the agent.
- **Split panes and tabs.** Resizable split panes with chat, terminal, diff,
  files and browser tabs. Quick open across workspaces and actions. Markdown,
  image, PDF and source previews. Browser panel with design mode that copies
  an element's selector, HTML and styles into the agent prompt.
- **Run anywhere.** Optional bearer token, remote URL connections in the web UI,
  SSH tunnels and paired machines through `berth pair`, and machine labels on
  every workspace.
- **Mobile PWA.** Installable responsive web app with manifest, icons, service
  worker, app badge and browser notifications when a workspace needs a human.
- **Integrations.** GitHub issues and pull requests, Linear issues, PR
  creation, failing checks and PR comments when tokens are configured;
  graceful empty states without tokens.
- **CLI.** `berth status`, workspace management, workers, orchestration, bots,
  schedules, triggers, automations, doctor and cleanup, browser open, pairing,
  machines, plugins and themes.
- **Usage.** Parses usage and rate-limit lines only when an agent prints them,
  with reset times when provided; otherwise shows Unknown.
- **Plugins and themes.** Plugin folder with validated `manifest.json`,
  example theme and agent plugins, plus Harbor and Daylight built-in themes.
- **Desktop shell.** Tauri 2 shell that starts or attaches to the local server
  and opens the shared web UI.
- **Tests and demo.** Vitest suites across core, server, CLI and web; Playwright
  end-to-end tests including phone width; demo recording and screenshots in
  `docs/`; benchmark script and measured numbers in `docs/BENCHMARKS.md`.

### Known limitations

See the Limitations section of the README. In short: no PTY, one process per
session, single-user server, no background push notifications, no code
splitting of the web bundle, and the desktop shell is checked in CI but not
signed or packaged for app stores.
