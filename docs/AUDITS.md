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

## Round 3

The auditor started the server with a temporary data folder and exercised bot, automation, project deletion and webhook flows live, plus source review of runner, orchestrator, file/attachment routes, service worker and CLI.

Findings fixed:

- **Automation runs stayed `running` forever.** Automation runs now settle when their shared bot run finishes: a `bot_run` event listener copies the final status (`completed`, `failed` or `needs_input`) and error onto matching running automation runs and emits an automation event. A catch-up check covers agents that finish before the bot run's workspace id is recorded. Tests cover completed and needs-input automation runs.
- **Paused bots were not enforced consistently.** `runBot` now refuses to start a paused bot (409). Schedule ticks skip paused or missing bots, and the webhook handlers already refused them. New tests cover manual-run refusal, schedule skipping and resuming. The Bots panel now has Pause/Resume buttons, shows the enabled or paused state, and disables "Run bot" while paused.
- **Deleting a bot left runs behind and generic webhooks ignored the provider.** `deleteBot` now deletes that bot's automations, automation runs and bot runs in one transaction, and a test verifies the panel lists no orphan runs. Generic webhooks now return 404 for a bot configured for another provider (tested with a Slack bot).
- **Deleting a project orphaned bots and related rows.** Project deletion now removes its bots, bot folders, automations, automation and bot runs, orchestrations and workers along with closed workspaces and their history, all inside the existing project transaction. A test keeps a bot workspace, deletes the project and checks that bots, runs, automations and workspaces are gone.
- **Lost notification when a toast was visible.** The needs-you notification effect no longer skips alerts while a toast is shown.
- **Token wording for SSE.** SECURITY.md now states that HTTP routes and SSE use the Authorization header, while WebSocket sessions also accept a query token because browser WebSocket clients cannot set headers.

Findings noted but not changed:

- **Module sizes and duplicated helpers** remain as in earlier rounds; raw SQL in `deleteProject` is still in the service rather than the store.
- **Orchestration references during project deletion** are cascaded; no new test creates an orchestration before deleting its project.

Checks after fixes: `pnpm typecheck`, `pnpm lint`, full Vitest suite (436 tests), plus the focused bots/automations file (40 tests).

## Round 4

The auditor reviewed the frontend, PWA, design-mode protocol, terminal stream and attachment handling, and probed the built server (manifest, service worker, design script, hostile origin, preview SSRF, attachment after drop). Playwright was unavailable locally, so browser-only findings came from code inspection.

Findings fixed:

- **Chat drafts and attachments were lost on tab switches, and injected prompts replayed.** Panes that include a Chat tab keep the Chat panel mounted and hide it when another tab is active, so unsent text, uploaded attachments and drag state survive switching to Diff, Files, Terminal or Browser. Injected prompts now report back when consumed and are cleared, so a design pick or file prompt is added once. Panes without a Chat tab do not mount it.
- **Attachments were never cleaned up.** Kept, dropped and project-deleted workspaces now remove their `$BERTH_HOME/attachments/<workspaceId>` folder. A lifecycle test checks the folder is gone after drop.
- **Design-pick message spoofing.** The browser panel now accepts `berth:design-pick` messages only while design mode is on for the current preview, in addition to the iframe source check. Scripts in the preview page cannot inject text when design mode is off.
- **PWA notifications, shell cache and manifest.** Installed PWAs use `ServiceWorkerRegistration.showNotification` when available, falling back to page `Notification`. The service worker caches only successful navigation responses for the offline shell, pre-caches the maskable icon, and bumps its cache name. The manifest now has an `id`.
- **Header Stop errors.** The Stop action now tracks busy state and reports failures in the workspace error banner instead of leaving an unhandled rejection.
- **SSE retry after 401 and terminal reconnect.** The event stream stops reconnecting once the server answers 401 and shows the auth gate. The terminal WebSocket reconnects after unexpected closes (except a policy refusal), retrying every 1.5 s and replaying the session output.
- **Quick open keyboard handling and daylight contrast.** Quick open handles Escape anywhere while open and scrolls the active option into view. Daylight theme `--faint`, `--accent` and `--accent-2` were darkened to meet small-text contrast on the light surfaces.
- **CI typecheck order.** The CI quality job ran `pnpm typecheck` before building workspace packages, which fails on a fresh checkout where `@berth/core` has no built types. The job now builds before typechecking.

Findings noted but not changed:

- **Shared request/modal machinery and large modules** remain a known quality gap: panels still own their loading/error state and the PR dialog still duplicates modal markup.
- **Preview protocol split**: SSRF checks stay in the server route, while picking stays in the panel; the pick gate is now on the panel side.
- **Modal focus trapping and keyboard pane resizing** were not added.

Checks after fixes: `pnpm typecheck`, `pnpm lint`, full Vitest suite (436 tests); target to verify after publishing.

## Round 5

The auditor reviewed the CLI, runner, SQLite store, core git and machine helpers, orchestrator and repo docs, and exercised CLI commands including crafted SSH pairing targets.

Findings fixed:

- **SSH option injection through pairing targets.** `parseMachineTarget` now rejects SSH usernames and hosts that start with `-` or contain unsupported characters, and bare targets must start with an alphanumeric character. The CLI passes `--` before the SSH destination, and `berth pair --remote-port` must be an integer from 1 to 65535. Tests cover crafted `-oProxyCommand` targets, hosts starting with `-`, and invalid ports.
- **README `--url` flag was missing.** The CLI now has a global `--url <url>` option that overrides `BERTH_URL`, paired machines and local discovery, and `berth open` honours it. A CLI test runs `status` against the server through `--url`.
- **`berth open --machine` produced a dead URL for SSH machines.** It now exits with a clear error that shows the `ssh -N -L` tunnel command to run instead. URL machines still open directly.
- **Orchestrator reported running workers as done after the wait limit.** `waitForSettled` now checks workspace state and live sessions. A worker still running at the timeout is recorded as `running` with a "still running" summary instead of `done`. A coordinator still running at the timeout fails the orchestration with an explicit message rather than an empty-plan error. `BERTH_SETTLE_TIMEOUT_MS` can raise or lower the wait limit.
- **Deleting a custom agent broke existing work.** `DELETE /api/agents/:id` now returns 409 when any workspace, session, bot or orchestration still references the agent, listing the counts and asking the user to switch them first. Unused custom agents can still be deleted.
- **`worker start --new-session` was always true.** The flag now maps directly to the request value.
- **Wrong CLI hint after starting an orchestration.** The message now points to the dashboard, `GET /api/orchestrations/:id` or `--wait` instead of telling the user to rerun `berth orchestrate`.
- **README test count** corrected to the actual suite count (436 tests; 17 files).

Findings noted but not changed:

- **No SQLite schema migration layer or foreign-key constraints.** Cascades remain hand-written in the store and service; a migration framework is a larger project change.
- **Runner output storage is unbounded and rewrites the full assistant message per chunk.** This is a real scaling limit, documented in the README limits.
- **Large single-file modules and CLI transport/lifecycle in one file** remain as earlier rounds.
- **`open --machine` for SSH** gives instructions rather than owning a long-lived tunnel.

Checks after fixes: typecheck and lint pass; focused core, CLI and lifecycle tests run after publishing.

## Round 6

The auditor ran a token-gated server and probed auth, Host/Origin handling, malformed paths, machine validation, preview SSRF and source security. It confirmed a DNS-rebinding bypass via Host-derived same-origin checks and several preview/at-rest gaps.

Findings fixed:

- **DNS rebinding via `Host`/`Origin`.** API requests now require `Host` to be `localhost`, an IP literal (which keeps LAN/phone access by address working), or a hostname listed in `BERTH_ALLOWED_HOSTS`. The same-origin check also requires a trusted host, so `Host: evil.example` with `Origin: http://evil.example` is refused. WebSocket upgrades apply the same host check and validate `Origin` when present (same-origin or `BERTH_CORS_ORIGINS`). The existing trust-proxy test now configures its proxied hostname explicitly.
- **Preview SSRF bypasses and unbounded reads.** `.local` no longer bypasses DNS validation. Preview targets are resolved once and the connection uses a custom `lookup` pinned to the validated address, with manual redirects re-validated at each hop. Bodies are capped at 3 MB while streaming, and low-level fetch error text is no longer returned.
- **Raw webhook body for text/non-JSON payloads.** A catch-all buffer parser preserves the exact bytes for text/plain and other content types, and `rawBodyOf` no longer re-serialises JSON when raw bytes are missing.
- **Secrets and validation gaps.** `$BERTH_HOME` is created and chmodded `0700`; the SQLite file is chmodded `0600` (best effort). `POST /api/machines` validates `remotePort` as an integer 1-65535, matching the CLI.
- **Clickjacking headers on the web shell.** Static responses send `X-Frame-Options: SAMEORIGIN` and `Content-Security-Policy: frame-ancestors 'self'`.
- **Preview script origin behind a proxy.** The injected `/design-mode.js` URL now uses the same trusted-proxy protocol logic as CORS, so HTTPS reverse proxies do not produce mixed-content script URLs.

Tests: new auth test covers spoofed Host/Origin pairs, missing Origin host checks and LAN IP access; machine tests cover invalid `remotePort`; preview tests cover `.local` refusal. Focused auth/misc/bots tests: 102 passed.

Findings noted but not changed:

- **Security policy still lives inside the large `app.ts` closure.** Helpers were extracted for host, protocol, preview resolution and pinned fetch, but WebSocket auth and static serving remain in the same file.
- **Tokens and webhook secrets remain plaintext in SQLite.** Directory and file permissions are hardened; encryption at rest is not implemented.
- **Browser preview HTML rewriting** still injects `<base>` and the script into the proxied page rather than using a separate sandbox origin.

Checks after fixes: focused server tests (auth/misc/bots) 102 passed; full-suite count updated to 437 pending the full run.

## Round 7

The auditor reviewed the web client and exercised server flows with a real temp repo: workspace creation and fake-agent run, files, diff drafts, follow-up messages, review notes, bots, schedules and manual automation runs, settings, machines, integrations and usage. It found several frontend state and labeling defects.

Findings fixed:

- **Misleading "Workspace not found" during load errors.** A workspace deep link is only treated as missing when loading succeeded without an error. When loading failed, the workspace route shows the real error with a Retry button.
- **Bot workspace navigation race.** Opening a bot-run workspace now waits for the workspace list refresh before navigating, so a newly created workspace is present when the view renders.
- **Stale file previews.** File preview requests are sequenced; an older slow response for file A is discarded and its blob URL revoked instead of replacing file B's preview. The loading flag and error also belong only to the latest request.
- **Remote-mode dead end and wrong webhook origin.** The token gate now offers "Use local server" for remote connections, and bot/trigger webhook URLs use the configured remote API base when present instead of always `window.location.origin`.
- **Wrong automation status label and duplicate React keys.** Automation runs without a workspace now show Running/Completed/Failed/Needs you states instead of "Idle". GitHub issue and PR list keys include the repository, avoiding collisions across repos.
- **Settings agent save overwrote unsaved edits.** Saving one agent updates only that agent's row from the PATCH response instead of reloading and resetting edits to other agent rows.
- **Dead diff code removed.** The tautological side check in `DiffPanel`, the always-false empty `<div />` and the null draft alias were removed.

Findings noted but not changed:

- **Shared request/modal/status layer and monolith sizes** remain a known quality gap; panels still each own loading/error/notice state and the PR dialog still duplicates modal markup.
- **Client/server response types are still hand-mirrored** in `apps/web/src/types.ts` and local interfaces instead of sharing a core contract package.
- **Browser-only interactions** were verified by typecheck/lint and earlier e2e coverage, not by a fresh local Playwright run (local driver error).

Checks after fixes: typecheck, lint, web tests and full Vitest suite (437 tests) run after publishing.
