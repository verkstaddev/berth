import { addProject, createWorkspace, expect, openWorkspace, screenshotsDir, test, waitForWorkspace } from "./fixtures.js";
import fs from "node:fs";

test.describe("phone width and installable PWA", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test("shows the fleet, opens the drawer, sends a reply and opens quick open at phone width", async ({ page, berth }) => {
    const project = await addProject(berth);
    const needs = await createWorkspace(berth, project.id, { title: "Waiting on you", task: "Ask a question [question]" });
    await waitForWorkspace(berth, needs.id, (w) => w.state === "needs_input");
    const review = await createWorkspace(berth, project.id, { title: "Ready for review", task: "Write mobile note [file=mobile.txt] [content=Mobile ready]" });
    await waitForWorkspace(berth, review.id, (w) => w.state === "review");

    await page.goto(berth.baseUrl, { waitUntil: "domcontentloaded" });
    await expect(page.locator(".hero h1")).toBeVisible();
    await expect(page.locator(".needs-count")).toHaveText("1");
    await expect(page.locator(".topbar")).toBeVisible();
    const homeOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(homeOverflow).toBeLessThanOrEqual(1);
    await page.screenshot({ path: `${screenshotsDir}/dashboard-mobile.png` });

    // The sidebar is a drawer at phone width.
    await page.getByRole("button", { name: "Open sidebar" }).click();
    await expect(page.locator(".sidebar.is-open")).toBeVisible();
    await page.locator(".sidebar .ws-item").filter({ hasText: "Waiting on you" }).click();
    await expect(page.locator(".workspace-view")).toBeVisible();
    await expect(page.locator(".workspace-header .state-badge")).toHaveText("Needs you");
    await expect(page.locator(".needs-banner")).toBeVisible();
    const workspaceOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(workspaceOverflow).toBeLessThanOrEqual(1);
    await page.screenshot({ path: `${screenshotsDir}/workspace-mobile.png` });

    // Reply from the phone chat.
    const composer = page.getByLabel("Message the agent");
    await composer.fill("Use the staging config [file=staging.txt] [content=Staging selected]");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await expect(page.locator(".msg-assistant").last()).toContainText("Fake agent received: Use the staging config", { timeout: 10_000 });
    await expect(page.locator(".workspace-header .state-badge")).toHaveText("Review", { timeout: 15_000 });

    // Quick open works from the phone top bar.
    await page.getByRole("button", { name: "Quick open" }).click();
    await expect(page.getByRole("dialog", { name: "Quick open" })).toBeVisible();
    await page.getByLabel("Quick open search").fill("Ready for review");
    await page.keyboard.press("Enter");
    await expect(page.locator(".workspace-title-wrap h1")).toHaveText("Ready for review");

    // Pane tabs remain reachable by horizontal scrolling in the tab bar.
    await page.getByRole("tab", { name: "Diff" }).click();
    await expect(page.locator(".diff-file-head")).toContainText("mobile.txt");
    const diffOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(diffOverflow).toBeLessThanOrEqual(1);
  });

  test("serves an installable web manifest, icons and a service worker", async ({ page, berth }) => {
    await addProject(berth);
    await page.goto(berth.baseUrl, { waitUntil: "domcontentloaded" });
    const manifest = await page.evaluate(async () => {
      const response = await fetch("/manifest.webmanifest");
      return { status: response.status, type: response.headers.get("content-type"), body: await response.json() };
    });
    expect(manifest.status).toBe(200);
    expect(manifest.type).toContain("manifest");
    expect(manifest.body.name).toContain("Berth");
    expect(manifest.body.short_name).toBe("Berth");
    expect(manifest.body.display).toBe("standalone");
    expect(manifest.body.start_url).toBe("/");
    const sizes = manifest.body.icons.map((icon: { sizes: string }) => icon.sizes);
    expect(sizes).toContain("192x192");
    expect(sizes).toContain("512x512");
    expect(manifest.body.icons.some((icon: { purpose?: string }) => icon.purpose === "maskable")).toBe(true);

    for (const path of ["/icons/icon-192.png", "/icons/icon-512.png", "/icons/icon-maskable-512.png"]) {
      const response = await page.request.get(`${berth.baseUrl}${path}`);
      expect(response.status()).toBe(200);
      expect(response.headers()["content-type"]).toContain("image/png");
      const body = await response.body();
      expect(body.length).toBeGreaterThan(1000);
    }

    const sw = await page.request.get(`${berth.baseUrl}/sw.js`);
    expect(sw.status()).toBe(200);
    expect(sw.headers()["content-type"]).toContain("javascript");

    // The service worker registers and becomes active on a secure local origin.
    const swState = await page.evaluate(async () => {
      if (!("serviceWorker" in navigator)) return "unsupported";
      const reg = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000)),
      ]);
      return reg && reg.active ? new URL(reg.active.scriptURL).pathname : "none";
    });
    expect(swState).toBe("/sw.js");
    const themeColor = await page.locator('meta[name="theme-color"]').getAttribute("content");
    expect(themeColor).toBe("#07141b");
    const appleCapable = await page.locator('meta[name="apple-mobile-web-app-capable"]').getAttribute("content");
    expect(appleCapable).toBe("yes");

    // Settings exposes the browser alert permission control the badge/notifications rely on.
    await page.getByRole("button", { name: "Settings" }).click();
    await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Allow browser alerts|Alerts allowed|Alerts blocked/ })).toBeVisible();
    await expect(page.getByText("Alerts arrive while this app is open or installed; background push is not included.")).toBeVisible();
  });
});

test.describe("desktop visuals", () => {
  test("captures a desktop dashboard screenshot with a small fleet", async ({ page, berth }) => {
    const project = await addProject(berth);
    await createWorkspace(berth, project.id, { title: "Fix onboarding copy", task: "Question about the onboarding copy [question]" });
    await createWorkspace(berth, project.id, { title: "Add greeting CLI flag", task: "Add the flag [file=greeting.txt] [content=Hello from the fleet]" });
    await createWorkspace(berth, project.id, { title: "Review docs links", task: "Review docs.", start: false });
    fs.mkdirSync(screenshotsDir, { recursive: true });
    await page.goto(berth.baseUrl, { waitUntil: "domcontentloaded" });
    await expect(page.locator(".ws-card")).toHaveCount(3);
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${screenshotsDir}/dashboard-desktop.png` });
  });
});
