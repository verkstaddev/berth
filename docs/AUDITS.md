# Audit log

Berth was reviewed in 20 sequential audit rounds before release. Each round was a fresh review of the whole workspace against the brief, followed by fixes for the real findings and a rerun of the affected checks. This file records what each round found and what changed. Scores are the auditor's scores at that moment, not a promise about later rounds.

| Round | Spec | Design | Correctness | Quality | Main outcome |
| --- | --- | --- | --- | --- | --- |
| 1 | 7 | 4 | 5 | 6 | Closed wildcard CORS, restricted preview proxy, wired agent plugins, fixed GitHub API endpoints, desktop graceful stop, docs copy |

## Round 1

The auditor started the server, installed both example plugins through the CLI, created a project and workspace, ran the plugin agent, and sent cross-origin and preflight requests.

Findings fixed:

- **Critical: wildcard CORS on the local server.** Any website could drive an unauthenticated local server, add an agent command and start it. The server now rejects any request whose `Origin` is not its own origin with 403, unless the origin is listed in the new `BERTH_CORS_ORIGINS` setting. Allowed origins get an exact `Access-Control-Allow-Origin` response. Same-origin requests and non-browser clients still work. Auth is still required when `BERTH_TOKEN` is set.
- **Browser preview could fetch arbitrary URLs.** The preview proxy now only accepts loopback and private-network targets, refuses credentials in URLs, blocks link-local and public addresses, resolves hostnames and checks every address, re-checks each redirect (manual redirects, at most three hops), and rejects lookups that fail.
- **Agent plugins were listed but not usable.** Installed `type: "agent"` plugins now appear in `/api/agents` and the agent picker as `plugin:<id>`, and the runner resolves them when a workspace starts. Commands support `{pluginDir}` so a plugin can run a bundled script from any worktree. The `fake-reviewer` example now bundles `agent.mjs` and uses that placeholder. Plugin agents cannot be edited or deleted from the agent command form; the UI hides delete for built-in agents.
- **GitHub panel used invalid endpoints and had no project binding.** GitHub issues and pull requests are now fetched from `/repos/{owner}/{repo}/issues` and `/repos/{owner}/{repo}/pulls` for each Berth project whose origin remote points at GitHub. Items carry the repository and matching project; the panel shows the repository, preselects the project in the new-workspace modal, and explains when no project has a GitHub remote. Mock GitHub tests were updated to the real endpoint shapes.
- **Desktop shell orphaned agent processes on quit.** On Unix, the Tauri shell now sends `SIGTERM`, waits up to five seconds for the server to run its shutdown hook and stop agent process groups, then falls back to killing the child.
- **Copy and docs drift.** README now lists the real seeded Claude Code command, describes plugin agents and the new project-scoped GitHub panels, documents `BERTH_CORS_ORIGINS`, the CORS policy and the preview restriction. Settings says Claude Code and Codex commands are seeded as editable commands. The CLI empty-plugin hint names the existing North Star theme.

Findings noted but not changed, with reasons:

- **Large modules** (`WorkspaceService`, `Modals.tsx`, `App.tsx`, `main.ts`, `db.ts`) remain large. Splitting them is a maintainability improvement, not a defect; it was left for later refactoring to avoid destabilizing tested flows right before release.
- **Duplicated wait loops and small helpers** in the orchestrator, bots and review code stay as they are. They are covered by tests and have slightly different settling rules.
- **`shellQuote`** is kept because it is used by the shell invocation builder and its tests; the task prompt itself travels through an environment variable.

Checks after fixes: `pnpm build`, `pnpm typecheck`, `pnpm lint`, focused server tests (75), full Vitest suite (428), local `cargo check` for the desktop shell.

## Round 2

The auditor started the built server with a temporary data folder, checked proxy origins, installed the fake-reviewer plugin, tested the preview proxy and read the round 1 changes.

Findings fixed:

- **HTTPS reverse proxy broke same-origin checks.** The server now has an explicit `BERTH_TRUST_PROXY` setting (off by default). When enabled, `X-Forwarded-Proto` is trusted for the same-origin calculation, so a dashboard served at `https://berth.example.com` behind a TLS-terminating proxy is accepted. A test covers both the default refusal and the trusted-proxy acceptance, including a cross-host refusal.
- **`.env.example` missed the new variables.** `BERTH_CORS_ORIGINS` and `BERTH_TRUST_PROXY` are now documented in `.env.example`, the README environment table and the security notes.
- **Generic webhook trigger secrets had no tests.** New server tests sign a generic webhook with the trigger's own `webhookSecret` (accepted), with wrong secrets (401), and with the secret of a disabled trigger (401, no run created).
- **One failing GitHub repository hid all others.** GitHub issues and pull requests are now loaded per repository; a failed repository becomes an entry in an `errors` list shown in the panel while items from other repositories still load. If every repository fails, the API still returns 502 with the upstream error. New tests cover a 403 on a second repository while the first succeeds.
- **Dead plugin type and settings controls.** The unused `integration` plugin type was removed from the manifest type and validation (plugins are themes or agents). Plugin agent rows in Settings now disable their name and command inputs because plugin agents are read-only and managed by their plugin folder.

Findings noted but not changed:

- **Drag-and-drop and notification coverage** still relies on source review and the existing browser test flows; no new automated test was added for native drag events or the Notification API in this round.
- **Module sizes and duplicated helpers** remain as explained in round 1.

Checks after fixes: focused Vitest run (125 tests across the changed files), `pnpm typecheck`, `pnpm lint`. Full suite and end-to-end run reported at final QC.
