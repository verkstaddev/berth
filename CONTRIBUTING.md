# Contributing to Berth

Thanks for considering a contribution. Bug reports, fixes, tests, docs and
focused features are welcome.

## Development setup

Requirements:

- Node.js 24 or newer (the server uses the built-in `node:sqlite` module)
- pnpm 9.15.4 (`corepack enable` picks the version from `package.json`)
- git
- For end-to-end tests: Playwright Chromium (`pnpm exec playwright install chromium`; on Linux also install the dependencies with `--with-deps`)
- For the desktop shell only: Rust, plus the Tauri 2 system packages listed in [apps/desktop/README.md](apps/desktop/README.md)

```bash
pnpm install
pnpm build
pnpm test          # vitest: core, server, CLI and web unit tests
pnpm start         # serves the web UI and API on http://127.0.0.1:4317
```

Useful scripts:

| Command | What it does |
| --- | --- |
| `pnpm typecheck` | TypeScript check for every workspace package |
| `pnpm lint` | ESLint over the repository |
| `pnpm build` | Builds core, server, web and CLI in dependency order |
| `pnpm test` | Vitest unit and integration tests |
| `pnpm test:e2e` | Playwright tests in `tests/e2e` (run `pnpm build` first) |
| `pnpm demo` | Records `docs/demo.mp4` and refreshes `docs/screenshots/` with a three-agent fake fleet |
| `pnpm benchmark` | Writes measured numbers to `docs/BENCHMARKS.md` |

The web UI is embedded by the server from `apps/web/dist`. Run `pnpm build`
(or `pnpm --filter @berth/web build`) after changing web code and restart the
server if it is already running.

## Where things live

| Path | Area |
| --- | --- |
| `packages/core` | Pure TypeScript helpers: git worktrees, diff parser, shell quoting, needs-input detection, usage parsing, cron, webhook signatures, plugins, machines |
| `packages/server` | Fastify API, SQLite store, agent runner, workspace service, orchestrator, bots, automations, integrations, static web |
| `apps/web` | React + Vite PWA dashboard |
| `apps/cli` | `berth` command line client |
| `apps/desktop` | Optional Tauri 2 shell |
| `examples/agents/fake-agent.mjs` | Deterministic stand-in agent used by tests and the demo |
| `examples/plugins` | Two example plugins (theme and agent) |
| `tests/e2e` | Playwright tests and the demo recorder |

## Tests and fake services

- Unit and server tests must not call the network. Use temporary `BERTH_HOME`
  folders, real temporary git repositories (`git init` plus an explicit
  identity), and the fake agent. For GitHub and Linear, point the server at a
  local mock HTTP server (see `packages/server/test/server-integrations.test.ts`).
- Playwright tests start their own server on an ephemeral port through
  `tests/e2e/fixtures.ts`; each test gets a fresh data folder and repository.
- Do not commit tokens, real webhook payloads with private data, or `.env`
  files. Use the placeholders in `.env.example`.

## Pull requests

- Keep a pull request focused. One behavior change with its tests and docs is
  ideal.
- Run `pnpm typecheck`, `pnpm lint`, `pnpm test` and, if you touched the UI or
  main flows, `pnpm test:e2e` before opening the pull request.
- If you change the Rust shell, run `cargo check --manifest-path
  apps/desktop/src-tauri/Cargo.toml` and say which OS and system packages you
  used.
- Describe what changed and how you verified it. Note any limitation you know
  about. Screenshots or a short recording help for UI changes.
- The CI workflow (`.github/workflows/ci.yml`) runs typecheck, lint, build,
  unit tests, `cargo check` and Playwright on every pull request.

## Style

- TypeScript with `strict` on. Prefer small modules with named exports.
- Command execution uses argument arrays (`execFile`) or the shell helpers in
  `packages/core/src/shell.ts`. Never build a shell string from untrusted task
  text, branch names or file paths.
- File access stays inside the expected worktree or data folder. Use the path
  guards in `@berth/core` for anything that touches worktrees.
- Webhook handlers must verify signatures with the helpers in
  `packages/core/src/security.ts` before starting work.
- Usage numbers are shown only when an agent actually printed them. Do not add
  estimates or placeholder numbers.
- Plain English in UI text and docs. No hype.

## Code of conduct

Participation is covered by [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## License

By contributing, you agree that your contributions are licensed under the MIT
License in [LICENSE](LICENSE).
