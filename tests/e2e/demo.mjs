// Records docs/demo.mp4 and refreshes docs/screenshots/* using a fake fleet of
// three agents. Run `pnpm build` first, then `pnpm demo`.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");
const ffmpeg = require("ffmpeg-static");
const { createBerthServer } = await import(path.join(root, "packages/server/dist/index.js"));

const docs = path.join(root, "docs");
const shots = path.join(docs, "screenshots");
fs.mkdirSync(shots, { recursive: true });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "berth-demo-"));
const repo = path.join(tmp, "harbor-app");
const home = path.join(tmp, "home");
const videoDir = path.join(tmp, "video");
fs.mkdirSync(path.join(repo, "src"), { recursive: true });
fs.mkdirSync(path.join(repo, "docs"), { recursive: true });
fs.mkdirSync(videoDir, { recursive: true });

const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
git("init", "-q", "-b", "main");
git("config", "user.name", "Berth Demo");
git("config", "user.email", "demo@example.com");
fs.writeFileSync(path.join(repo, "README.md"), "# Harbor App\n\nA tiny demo project used in the Berth walkthrough.\n");
fs.writeFileSync(path.join(repo, "src/app.js"), "export function greet(name) {\n  return `Hello, ${name}!`;\n}\n\nexport const version = '1.0.0';\n");
fs.writeFileSync(path.join(repo, "docs/guide.md"), "# Guide\n\nRun `node src/app.js` after adding an entry point.\n\n- Keep pull requests small\n- Leave notes in review\n");
git("add", ".");
git("commit", "-q", "-m", "Initial commit");

const server = await createBerthServer({ home, port: 0, schedulerIntervalMs: 0, idleTimeoutMs: 4000, maxOrchestrationWorkers: 3 });
await server.app.listen({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${server.app.server.address().port}`;
const api = async (method, route, body) => {
  const response = await fetch(base + route, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json();
  if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${JSON.stringify(data)}`);
  return data;
};
const project = (await api("POST", "/api/projects", { path: repo })).project;

const fleet = [
  { title: "Add harbor greeting", task: "Create the greeting module and a city tag [file=src/greeting.js] [content=export function harborGreeting(city) { return 'Ahoy, ' + city + '! Welcome to the harbor.'; }] [file=src/city.js] [content=export const city = 'Portland';] [slow=420]" },
  { title: "Question: staging or production?", task: "Prepare the deploy config [question]" },
  { title: "Update onboarding docs", task: "Refresh the onboarding guide [interactive] [file=docs/onboarding.md] [content=# Onboarding - clone the repo, run the app, open a pull request] [slow=350]" },
];
for (const item of fleet) {
  await api("POST", "/api/workspaces", { projectId: project.id, title: item.title, task: item.task, initialMessage: item.task });
}
const deadline = Date.now() + 20000;
for (;;) {
  const list = (await api("GET", "/api/workspaces")).workspaces;
  const greeting = list.find((workspace) => workspace.title === fleet[0].title);
  const question = list.find((workspace) => workspace.title === fleet[1].title);
  const onboarding = list.find((workspace) => workspace.title === fleet[2].title);
  if (greeting?.state === "review" && question?.state === "needs_input" && onboarding?.state === "working") break;
  if (Date.now() > deadline) throw new Error(`Fleet did not settle: ${JSON.stringify(list.map((workspace) => [workspace.title, workspace.state]))}`);
  await new Promise((resolve) => setTimeout(resolve, 150));
}

const browser = await chromium.launch();
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const errors = [];

// Desktop walkthrough, recorded for docs/demo.mp4.
const context = await browser.newContext({
  viewport: { width: 1440, height: 900 },
  recordVideo: { dir: videoDir, size: { width: 1440, height: 900 } },
});
const page = await context.newPage();
page.on("pageerror", (error) => errors.push(error.message));
const video = page.video();
await page.goto(base, { waitUntil: "domcontentloaded" });
await page.waitForSelector(".ws-card");
await pause(1800);
await page.screenshot({ path: path.join(shots, "dashboard-desktop.png") });

// Review a diff, leave a line note and send it back to the agent.
await page.locator(".ws-card").filter({ hasText: "Add harbor greeting" }).click();
await page.waitForSelector(".workspace-view");
await pause(1400);
await page.getByRole("tab", { name: "Diff" }).click();
await page.waitForSelector(".diff-file-head");
await pause(1200);
await page.getByRole("button", { name: /Add note at new line 1 of src\/city.js/ }).click();
await page.getByLabel("Review note").fill("Use the city from src/city.js in the docs example too.");
await pause(500);
await page.screenshot({ path: path.join(shots, "review-desktop.png") });
await page.getByRole("button", { name: "Add note", exact: true }).click();
await pause(900);
await page.getByRole("button", { name: /Send 1 note to agent/ }).click();
await pause(1200);
await page.getByRole("tab", { name: "Chat" }).click();
await page.waitForSelector(".msg-assistant");
await page.waitForFunction(() => document.querySelectorAll(".msg-assistant").length >= 2, null, { timeout: 10000 }).catch(() => undefined);
await pause(2000);
await page.screenshot({ path: path.join(shots, "workspace-desktop.png") });

// Answer the agent that needs a human, then keep and merge the result.
await page.locator(".back-btn").click();
await page.waitForSelector(".ws-card");
await pause(800);
await page.locator(".ws-card").filter({ hasText: "staging or production" }).click();
await page.waitForSelector(".workspace-view");
await pause(1600);
    await page.getByLabel("Message the agent").fill("Use staging for now [file=docs/deploy.md] [content=Deploy target: staging] [slow=300]");
await pause(400);
await page.getByRole("button", { name: "Send", exact: true }).click();
await page.waitForSelector(".workspace-notice", { timeout: 1500 }).catch(() => undefined);
await page.waitForFunction(() => {
  const badge = document.querySelector(".workspace-header .state-badge");
  return badge && /Review/.test(badge.textContent || "");
}, null, { timeout: 15000 });
await pause(900);
await page.getByRole("button", { name: "Keep & merge" }).click();
await page.waitForFunction(() => {
  const badge = document.querySelector(".workspace-header .state-badge");
  return badge && /Kept/.test(badge.textContent || "");
}, null, { timeout: 15000 });
await pause(1400);
await page.locator(".back-btn").click();
await page.waitForSelector(".ws-card");
await pause(2200);
await page.screenshot({ path: path.join(shots, "dashboard-after-merge.png") });
await context.close();

const webm = await video.path();
const mp4 = path.join(docs, "demo.mp4");
execFileSync(ffmpeg, ["-y", "-i", webm, "-c:v", "libx264", "-preset", "medium", "-crf", "24", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", mp4], { stdio: "pipe" });

// Phone width screenshots.
const mobileContext = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
const mobile = await mobileContext.newPage();
mobile.on("pageerror", (error) => errors.push(error.message));
await mobile.goto(base, { waitUntil: "domcontentloaded" });
await mobile.waitForSelector(".ws-card");
await pause(700);
await mobile.screenshot({ path: path.join(shots, "dashboard-mobile.png") });
await mobile.getByRole("button", { name: "Open sidebar" }).click();
await mobile.locator(".sidebar .ws-item").filter({ hasText: "staging or production" }).click();
await mobile.waitForSelector(".workspace-view");
await pause(900);
await mobile.screenshot({ path: path.join(shots, "workspace-mobile.png") });
await mobileContext.close();

await browser.close();
await server.app.close();
fs.rmSync(tmp, { recursive: true, force: true });

if (errors.length > 0) {
  console.error("Page errors during the demo:", errors);
  process.exitCode = 1;
} else {
  const size = (fs.statSync(mp4).size / (1024 * 1024)).toFixed(2);
  console.log(`Recorded ${mp4} (${size} MB) and refreshed screenshots in docs/screenshots/.`);
}
