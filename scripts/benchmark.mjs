// Measures a few real numbers for the README and docs/BENCHMARKS.md.
// Run `pnpm build && pnpm benchmark` from the repository root.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { createBerthServer } = await import(path.join(root, "packages/server/dist/index.js"));

if (!fs.existsSync(path.join(root, "apps/web/dist")) || !fs.existsSync(path.join(root, "packages/server/dist/index.js"))) {
  console.error("Build first: pnpm build && pnpm benchmark");
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "berth-bench-"));
process.on("exit", () => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of the temporary benchmark folder.
  }
});
const repo = path.join(tmp, "repo");
fs.mkdirSync(repo, { recursive: true });
const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
git("init", "-q", "-b", "main");
git("config", "user.name", "Benchmark");
git("config", "user.email", "benchmark@example.com");
fs.writeFileSync(path.join(repo, "README.md"), "# Benchmark repo\n");
git("add", ".");
git("commit", "-q", "-m", "Initial commit");

const now = () => Number(process.hrtime.bigint()) / 1e6;
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
};
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
};
const round = (value, digits = 1) => Number(value.toFixed(digits));

// 1. Cold server start: create the server, open SQLite, bind a loopback port.
const starts = [];
for (let i = 0; i < 5; i += 1) {
  const home = path.join(tmp, `home-start-${i}`);
  const t0 = now();
  const server = await createBerthServer({ home, schedulerIntervalMs: 0, idleTimeoutMs: 0 });
  await server.app.listen({ port: 0, host: "127.0.0.1" });
  starts.push(now() - t0);
  await server.app.close();
}

// Main server for the rest of the measurements.
const home = path.join(tmp, "home");
const server = await createBerthServer({ home, schedulerIntervalMs: 0, idleTimeoutMs: 0, maxOrchestrationWorkers: 3 });
await server.app.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${server.app.server.address().port}`;
const api = async (method, route, body) => {
  const response = await fetch(base + route, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json();
  if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${JSON.stringify(data)}`);
  return data;
};
const project = (await api("POST", "/api/projects", { path: repo })).project;

// 2. README / summary API latency with 10 idle workspaces.
for (let i = 0; i < 10; i += 1) {
  await api("POST", "/api/workspaces", { projectId: project.id, title: `Idle workspace ${i}`, task: "Idle", start: false });
}
const listLatency = [];
for (let i = 0; i < 200; i += 1) {
  const t0 = now();
  await api("GET", "/api/workspaces");
  listLatency.push(now() - t0);
}

// 3. Fleet of 8 fake agents started at once: worktree + process + file write + state to review.
const fleetSize = 8;
const fleetStart = now();
const created = await Promise.all(
  Array.from({ length: fleetSize }, (_, i) =>
    api("POST", "/api/workspaces", {
      projectId: project.id,
      title: `Benchmark agent ${i + 1}`,
      task: `Write benchmark note ${i + 1} [file=bench-${i + 1}.txt] [content=benchmark ${i + 1}]`,
      initialMessage: `Write benchmark note ${i + 1} [file=bench-${i + 1}.txt] [content=benchmark ${i + 1}]`,
    }),
  ),
);
const ids = created.map((entry) => entry.workspace.id);
let fleetMs = 0;
for (;;) {
  const { workspaces } = await api("GET", "/api/workspaces");
  const mine = workspaces.filter((workspace) => ids.includes(workspace.id));
  if (mine.every((workspace) => workspace.state === "review")) {
    fleetMs = now() - fleetStart;
    break;
  }
  if (now() - fleetStart > 30000) throw new Error("Fleet benchmark timed out");
  await new Promise((resolve) => setTimeout(resolve, 25));
}

// 4. Review list of a 10-file diff.
const multi = await api("POST", "/api/workspaces", {
  projectId: project.id,
  title: "Ten file diff",
  task: `Ten files ${Array.from({ length: 10 }, (_, i) => `[file=batch/file-${i + 1}.txt] [content=line ${i + 1}]`).join(" ")}`,
  initialMessage: `Ten files ${Array.from({ length: 10 }, (_, i) => `[file=batch/file-${i + 1}.txt] [content=line ${i + 1}]`).join(" ")}`,
});
for (;;) {
  const { workspace } = await api("GET", `/api/workspaces/${multi.workspace.id}`);
  if (workspace.state === "review") break;
  await new Promise((resolve) => setTimeout(resolve, 25));
}
const diffLatency = [];
for (let i = 0; i < 30; i += 1) {
  const t0 = now();
  await api("GET", `/api/workspaces/${multi.workspace.id}/diff`);
  diffLatency.push(now() - t0);
}

await server.app.close();

// 5. Web bundle sizes (built assets).
const assetDir = path.join(root, "apps/web/dist/assets");
const assets = fs.readdirSync(assetDir).sort().map((name) => {
  const content = fs.readFileSync(path.join(assetDir, name));
  return { name, raw: content.length, gzip: zlib.gzipSync(content).length };
});
const js = assets.find((asset) => asset.name.endsWith(".js"));
const css = assets.find((asset) => asset.name.endsWith(".css"));

const nodeVersion = process.version;
const platform = `${os.type()} ${os.release()} ${os.arch()}`;
const cpus = os.cpus().length ? `${os.cpus().length} vCPU (${os.cpus()[0].model})` : "unknown";

const lines = [
  "# Measured numbers",
  "",
  `Measured with \`pnpm benchmark\` on ${platform} with Node ${nodeVersion}, ${cpus}. This is a shared cloud container, not a tuned benchmark machine; treat these as rough figures and re-run the script on your own hardware.`,
  "",
  "| Measurement | Result |",
  "| --- | --- |",
  `| Cold server start (SQLite + HTTP bind), median of 5 | ${round(median(starts))} ms (range ${round(Math.min(...starts))}–${round(Math.max(...starts))} ms) |`,
  `| \`GET /api/workspaces\` with 10 idle workspaces, 200 requests | median ${round(median(listLatency))} ms, p95 ${round(percentile(listLatency, 95))} ms |`,
  `| Fleet of ${fleetSize} fake agents at once, create to all in review | ${round(fleetMs)} ms total, ${round(fleetMs / fleetSize)} ms per workspace |`,
  `| \`GET /api/workspaces/:id/diff\` for a 10-file added diff, 30 requests | median ${round(median(diffLatency))} ms, p95 ${round(percentile(diffLatency, 95))} ms |`,
  `| Web app JavaScript bundle (${js?.name ?? "n/a"}) | ${js ? `${round(js.raw / 1024)} KB raw, ${round(js.gzip / 1024)} KB gzip` : "n/a"} |`,
  `| Web app CSS bundle (${css?.name ?? "n/a"}) | ${css ? `${round(css.raw / 1024)} KB raw, ${round(css.gzip / 1024)} KB gzip` : "n/a"} |`,
  "",
  "## Notes",
  "",
  "- The fleet measurement includes git worktree creation, process spawn, the fake agent writing files, and state polling until every workspace reaches `review`.",
  "- Tests use real temporary git repositories and the fake agent; no model calls or network calls are involved.",
  "- `GET /api/workspaces` includes a lightweight diff summary for each active workspace, which is why it is slower than a plain SQLite read.",
  "- The web app is a single bundle today (React, xterm and the UI). It is not code-split; see the limitations in the README.",
  "",
];
const output = lines.join("\n");
fs.writeFileSync(path.join(root, "docs/BENCHMARKS.md"), output);
console.log(output);
fs.rmSync(tmp, { recursive: true, force: true });
