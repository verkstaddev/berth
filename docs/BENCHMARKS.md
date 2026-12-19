# Measured numbers

Measured with `pnpm benchmark` on Linux 7.0.0-38-generic x64 with Node v24.22.1, 4 vCPU (AMD Ryzen 7 3800X 8-Core Processor). This is a shared cloud container, not a tuned benchmark machine; treat these as rough figures and re-run the script on your own hardware.

| Measurement | Result |
| --- | --- |
| Cold server start (SQLite + HTTP bind), median of 5 | 32 ms (range 28.7–92.6 ms) |
| `GET /api/workspaces` with 10 idle workspaces, 200 requests | median 48.8 ms, p95 88.5 ms |
| Fleet of 8 fake agents at once, create to all in review | 872.9 ms total, 109.1 ms per workspace |
| `GET /api/workspaces/:id/diff` for a 10-file added diff, 30 requests | median 56.3 ms, p95 79 ms |
| Web app JavaScript bundle (index-BH7BtvEe.js) | 630 KB raw, 174.8 KB gzip |
| Web app CSS bundle (index-CmCN0IKv.css) | 55.3 KB raw, 11.5 KB gzip |

## Notes

- The fleet measurement includes git worktree creation, process spawn, the fake agent writing files, and state polling until every workspace reaches `review`.
- Tests use real temporary git repositories and the fake agent; no model calls or network calls are involved.
- `GET /api/workspaces` includes a lightweight diff summary for each active workspace, which is why it is slower than a plain SQLite read.
- The web app is a single bundle today (React, xterm and the UI). It is not code-split; see the limitations in the README.
