# Security policy

Berth runs coding agents on your own machine and can start processes, edit
files and merge git branches. Please treat security reports seriously and
report them privately.

## Reporting a vulnerability

Do not open a public issue for a vulnerability. Use GitHub's private
vulnerability reporting for this repository: go to the **Security** tab of
`auzzybuilds/berth` and choose **Report a vulnerability**. That opens a
private advisory visible only to the maintainers.

Please include:

- what you found and why it matters,
- steps to reproduce or a small proof of concept,
- the version or commit you tested,
- any suggested fix or mitigation.

You can expect an initial reply within a few days. Please give the maintainer
a reasonable window to release a fix before public disclosure.

## Supported versions

Only the latest commit on `main` receives security fixes while the project is
in 0.x.

## Scope and design notes

Berth is local-first by design. These properties are enforced in code and
covered by tests:

- **Loopback by default.** The server binds to `127.0.0.1` unless
  `BERTH_HOST` says otherwise. Binding to a non-loopback address without
  `BERTH_TOKEN` is refused by the server configuration.
- **Bearer token.** When `BERTH_TOKEN` is set, API routes, the SSE stream and
  WebSocket sessions require a bearer token. The design-mode helper is public
  and carries no secrets; each preview load gets a random per-load token. HTTP
  routes and SSE use `Authorization: Bearer <token>`; WebSocket sessions accept
  the same header or a `token` query parameter because browser WebSocket clients
  cannot set headers. Comparisons are timing-safe. The token is never embedded
  in served HTML or JavaScript.
- **Webhook signatures.** GitHub (`X-Hub-Signature-256`), Slack (`v0` HMAC
  over timestamp and body, with a replay window), Linear (HMAC-SHA256) and
  generic webhooks (`X-Berth-Signature`) are verified with timing-safe
  comparisons before any run starts. A missing or wrong signature returns 401.
- **No wildcard CORS or cross-site writes.** Requests from another browser origin
  are refused with 403 unless that exact origin is listed in
  `BERTH_CORS_ORIGINS`. This blocks a random web page from driving a local
  server, even when no bearer token is configured. Same-origin requests and
  non-browser clients without an `Origin` header (CLI, webhooks) still work.
- **Reverse proxies are opt-in.** `X-Forwarded-Proto` is ignored unless
  `BERTH_TRUST_PROXY=1` is set, so a direct client cannot spoof the scheme.
  Enable it only when Berth listens behind a proxy you control.
- **No shell injection from task text.** Agent commands are shell templates.
  `{prompt}` is replaced with a shell-quoted value in an environment variable,
  and task text, file names, review notes and webhook fields are never
  concatenated into a command line. Git operations use argument arrays.
- **Worktree path checks.** Workspace paths must be the exact expected folder
  under `$BERTH_HOME/worktrees`, registered as a git worktree of the project,
  and must not escape through symlinks. Branches must use the `berth/` prefix.
- **Review notes and attachments** are length-limited and stored in SQLite or
  under `$BERTH_HOME/attachments`. File preview and raw file reads resolve
  inside the workspace worktree only.
- **Tokens at rest.** GitHub and Linear tokens live in the local SQLite
  database in `$BERTH_HOME`. Settings endpoints return only whether a token is
  configured, never the token. The server does not forward its own bearer
  token or integration tokens to agent processes (they are stripped from the
  child environment).
- **Design mode** injects a small read-only helper script into the previewed
  page. It only reports the clicked element's selector, HTML and computed
  styles to the Berth parent window when design mode is explicitly turned on
  and the message carries the random token for that preview load. Only
  trusted clicks are accepted, the parent checks the message source and
  token, and the user must confirm each pick before it enters the prompt.
  Scripts in the previewed page can read the token, so the confirmation
  click is the trust boundary. The preview iframe is sandboxed without
  same-origin access.

## Known limitations relevant to security

- There is no multi-user account system or per-workspace authorization. Anyone
  who can reach the server with the bearer token has full control. Keep the
  server on loopback, or expose it only over a private network, SSH tunnel or
  TLS-terminating reverse proxy.
- Bot runs and scheduled automations run with the same OS user as the server.
  Treat the bot definitions and webhook secrets as trusted configuration.
- The browser preview fetches http(s) URLs on the server and renders the result
  in a sandboxed iframe. It only accepts loopback and private-network targets
  (re-checked on every redirect) and refuses credentials in URLs, but a page
  you preview still came from your local or LAN network. Only preview sites you
  trust.
- Remote connections from the web UI store the remote URL and token in the
  browser's `localStorage`. Use a dedicated token and HTTPS.


## Host, preview and storage hardening

- API and WebSocket requests only accept `localhost`, IP-literal hosts, or hostnames listed in `BERTH_ALLOWED_HOSTS`. Same-origin checks no longer trust an arbitrary `Host` header, which blocks DNS-rebinding pages that resolve an attacker hostname to loopback. WebSocket upgrades also check `Origin`.
- Browser preview resolves the target first and connects to the validated address with a custom DNS lookup, so the address cannot change between validation and the request. Only `localhost`, `.localhost`, private and loopback IPs are allowed; `.local` hostnames are no longer skipped. Response bodies are capped at 3 MB while streaming, and fetch error details are not returned to the client.
- Raw webhook bytes are preserved for JSON, form, text and other content types, so signatures are verified over the exact received body.
- `BERTH_HOME` is created/chmodded `0700` and the SQLite database is chmodded `0600` on a best-effort basis. GitHub/Linear tokens and bot secrets are still stored in plaintext in that database; protect the home directory and back it up accordingly.
- Static web responses send `X-Frame-Options: SAMEORIGIN` and `Content-Security-Policy: frame-ancestors 'self'`.
