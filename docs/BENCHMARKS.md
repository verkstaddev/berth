# Measured numbers

Measured with `pnpm benchmark` on Linux 7.0.0-38-generic x64 with Node v24.22.1, 2 vCPU (AMD Ryzen 7 3800X 8-Core Processor). This is a shared cloud container, not a tuned benchmark machine; treat these as rough figures and re-run the script on your own hardware.

| Measurement | Result |
| --- | --- |
| Cold server start (SQLite + HTTP bind), median of 5 | 39 ms (range 32.4–156.5 ms) |
| `GET /api/workspaces` with 10 idle workspaces, 200 requests | median 48.9 ms, p95 74.7 ms |
| Fleet of 8 fake agents at once, create to all in review | 982.5 ms total, 122.8 ms per workspace |
| `GET /api/workspaces/:id/diff` for a 10-file added diff, 30 requests | median 52.6 ms, p95 77.2 ms |
| Web app JavaScript bundle (index-DTrfXkWJ.js) | 620.4 KB raw, 172.3 KB gzip |
| Web app CSS bundle (index-b7FqRO4J.css) | 54.1 KB raw, 11.3 KB gzip |

## Notes

- The fleet measurement includes git worktree creation, process spawn, the fake agent writing files, and state polling until every workspace reaches `review`.
- Tests use real temporary git repositories and the fake agent; no model calls or network calls are involved.
- `GET /api/workspaces` includes a lightweight diff summary for each active workspace, which is why it is slower than a plain SQLite read.
- The web app is a single bundle today (React, xterm and the UI). It is not code-split; see the limitations in the README.
