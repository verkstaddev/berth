import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { coordinatorPrompt, parseWorkerPlan } from "@berth/server";
import {
  createProject,
  createWorkspace,
  get,
  post,
  scriptCommand,
  setupServer,
  waitFor,
  waitForWorkspace,
  type TestServer,
} from "./helpers.js";

describe("worker plan parsing", () => {
  it("parses a fenced JSON plan with surrounding prose", () => {
    const reply = 'Here is my plan:\n\n```json\n{"workers":[{"title":"API","prompt":"Build the API"},{"title":"UI","prompt":"Build the UI"}]}\n```\nGood luck.';
    expect(parseWorkerPlan(reply, 4)).toEqual([
      { title: "API", prompt: "Build the API" },
      { title: "UI", prompt: "Build the UI" },
    ]);
  });

  it("parses raw JSON and tight code fences", () => {
    expect(parseWorkerPlan('{"workers":[{"title":"One","prompt":"Do one"}]}', 4)).toEqual([{ title: "One", prompt: "Do one" }]);
    expect(parseWorkerPlan('```\n{"workers":[{"title":"Two","prompt":"Do two"}]}\n```', 4)).toEqual([{ title: "Two", prompt: "Do two" }]);
    expect(
      parseWorkerPlan('Example: ```json\n{"note":"not a plan"}\n```\nReal plan: ```json\n{"workers":[{"title":"Three","prompt":"Do three"}]}\n```', 4),
    ).toEqual([{ title: "Three", prompt: "Do three" }]);
  });

  it("caps the plan at maxWorkers and trims fields", () => {
    const plan = { workers: [{ title: "  A  ", prompt: "  do a  " }, { title: "B", prompt: "do b" }, { title: "C", prompt: "do c" }] };
    expect(parseWorkerPlan(JSON.stringify(plan), 2)).toEqual([
      { title: "A", prompt: "do a" },
      { title: "B", prompt: "do b" },
    ]);
    expect(parseWorkerPlan(JSON.stringify({ workers: [{ title: "x".repeat(150), prompt: "p" }] }), 1)[0]!.title).toHaveLength(100);
  });

  it("rejects replies without JSON, with empty workers or missing fields", () => {
    expect(() => parseWorkerPlan("I am not sure how to split this.", 4)).toThrow(/No JSON plan/);
    expect(() => parseWorkerPlan('{"workers":[]}', 4)).toThrow(/non-empty workers/);
    expect(() => parseWorkerPlan('{"tasks":[{"title":"x"}]}', 4)).toThrow(/non-empty workers/);
    expect(() => parseWorkerPlan('{"workers":[{"title":"No prompt"}]}', 4)).toThrow(/title and a prompt/);
    expect(() => parseWorkerPlan('{"workers":[{"prompt":"No title"}]}', 4)).toThrow(/title and a prompt/);
    expect(() => parseWorkerPlan('{"workers":["not an object"]}', 4)).toThrow(/title and a prompt/);
  });

  it("builds a coordinator prompt with the worker schema and task", () => {
    const prompt = coordinatorPrompt("Add tests for every module", 3);
    expect(prompt).toContain("You are the coordinator");
    expect(prompt).toContain("at most 3 workers");
    expect(prompt).toContain('{"workers":[{"title":"short title","prompt":"complete, self-contained instructions for one worker"}]}');
    expect(prompt).toContain("Add tests for every module");
  });
});

describe("orchestrations API", () => {
  let ctx: TestServer;
  let project: any;
  beforeEach(async () => {
    ctx = await setupServer();
    project = await createProject(ctx.server, ctx.repo);
  });
  afterEach(async () => {
    await ctx.close();
  });

  async function waitForOrchestration(id: string, statuses: string[], timeout = 20_000): Promise<any> {
    return waitFor(
      async () => (await get(ctx.server, `/api/orchestrations/${id}`)).body,
      (body) => statuses.includes(body.orchestration.status),
      { timeout, interval: 30, label: `orchestration ${id} in ${statuses.join("/")}` },
    );
  }

  it("starts an orchestration and reports validation errors", async () => {
    expect((await post(ctx.server, "/api/orchestrations", { projectId: project.id })).status).toBe(400);
    expect((await post(ctx.server, "/api/orchestrations", { projectId: "proj_missing", task: "Do it" })).status).toBe(404);
    expect((await post(ctx.server, "/api/orchestrations", { projectId: project.id, task: "Do it", agentConfigId: "missing" })).status).toBe(404);
    expect((await get(ctx.server, "/api/orchestrations")).body.orchestrations).toEqual([]);
    expect((await get(ctx.server, "/api/orchestrations/orch_missing")).status).toBe(404);
    expect((await post(ctx.server, "/api/orchestrations", { projectId: project.id, task: "   " })).status).toBe(400);
  });

  it("runs a coordinator, starts workers in their own worktrees and posts a report", async () => {
    const task = "Add a hello file for each platform team [workers=2]";
    const started = await post(ctx.server, "/api/orchestrations", { projectId: project.id, task });
    expect(started.status).toBe(202);
    expect(started.body.orchestration).toMatchObject({ project_id: project.id, task, status: "planning", result: null, error: null });
    expect(started.body.orchestration.coordinator_workspace_id).toBeTruthy();
    const coordinatorId = started.body.orchestration.coordinator_workspace_id as string;
    const orchestrationId = started.body.orchestration.id as string;

    const done = await waitForOrchestration(orchestrationId, ["needs_review", "failed"]);
    expect(done.orchestration.status).toBe("needs_review");
    expect(done.orchestration.error).toBeNull();
    expect(done.orchestration.result).toContain("Coordinator report for:");
    expect(done.workers).toHaveLength(2);
    expect(done.workers.map((worker: any) => worker.position)).toEqual([0, 1]);
    for (const worker of done.workers) {
      expect(worker.status).toBe("done");
      expect(worker.workspace).toBeTruthy();
      expect(worker.workspace.parent_id).toBe(coordinatorId);
      expect(worker.workspace.branch).toMatch(/^berth\//);
      expect(worker.workspace.state).toBe("review");
      expect(worker.summary).toContain("file(s)");
      expect(done.orchestration.result).toContain(worker.workspace.branch);
    }
    const fileOne = path.join(done.workers[0].workspace.path, "worker-1.txt");
    const fileTwo = path.join(done.workers[1].workspace.path, "worker-2.txt");
    expect(fs.readFileSync(fileOne, "utf8")).toBe("Result from worker 1\n");
    expect(fs.readFileSync(fileTwo, "utf8")).toBe("Result from worker 2\n");

    const coordinator = (await get(ctx.server, `/api/workspaces/${coordinatorId}`)).body;
    expect(coordinator.workspace.child_count).toBe(2);
    expect(coordinator.workspace.state).toBe("idle");
    const session = await get(ctx.server, `/api/sessions/${coordinator.sessions[0].id}`);
    const roles = session.body.messages.map((message: any) => message.role);
    expect(roles).toEqual(["user", "assistant", "system"]);
    const report = session.body.messages[2];
    expect(report.content).toContain("Coordinator report for:");
    expect(report.content).toContain("Review each worker diff, then keep or drop each workspace.");
    expect(JSON.parse(report.meta)).toMatchObject({ kind: "orchestration_report", orchestrationId });

    const list = await get(ctx.server, "/api/orchestrations");
    expect(list.body.orchestrations.map((entry: any) => entry.id)).toContain(orchestrationId);
  });

  it("caps workers at maxWorkers", async () => {
    const started = await post(ctx.server, "/api/orchestrations", { projectId: project.id, task: "Split this [workers=6]", maxWorkers: 1, title: "Small split" });
    expect(started.status).toBe(202);
    expect(started.body.orchestration.title).toBe("Small split");
    const done = await waitForOrchestration(started.body.orchestration.id, ["needs_review", "failed"]);
    expect(done.orchestration.status).toBe("needs_review");
    expect(done.workers).toHaveLength(1);
  });

  it("fails cleanly when the coordinator does not return a valid plan", async () => {
    const command = scriptCommand(ctx.root, "bad-planner.mjs", 'console.log("I cannot split this task into JSON.");\n');
    const agent = await post(ctx.server, "/api/agents", { name: "Bad planner", command });
    expect(agent.status).toBe(201);
    const started = await post(ctx.server, "/api/orchestrations", { projectId: project.id, task: "Plan this", agentConfigId: agent.body.agent.id });
    expect(started.status).toBe(202);
    const done = await waitForOrchestration(started.body.orchestration.id, ["failed", "needs_review"]);
    expect(done.orchestration.status).toBe("failed");
    expect(done.orchestration.error).toContain("did not return a valid worker plan");
    expect(done.workers).toEqual([]);
    const coordinator = (await get(ctx.server, `/api/workspaces/${started.body.orchestration.coordinator_workspace_id}`)).body;
    const session = await get(ctx.server, `/api/sessions/${coordinator.sessions[0].id}`);
    const last = session.body.messages[session.body.messages.length - 1];
    expect(last.role).toBe("system");
    expect(last.content).toContain("Orchestration failed:");
    expect(JSON.parse(last.meta).kind).toBe("orchestration_error");
  });

  it("fails cleanly when the coordinator asks for input", async () => {
    const command = scriptCommand(ctx.root, "asking-coordinator.mjs", 'console.log("[berth:needs-input] Which folder should I target?");\n');
    const agent = await post(ctx.server, "/api/agents", { name: "Asking planner", command });
    const started = await post(ctx.server, "/api/orchestrations", { projectId: project.id, task: "Plan this", agentConfigId: agent.body.agent.id });
    const done = await waitForOrchestration(started.body.orchestration.id, ["failed", "needs_review"]);
    expect(done.orchestration.status).toBe("failed");
    expect(done.orchestration.error).toContain("Coordinator needs input");
    expect(done.orchestration.error).toContain("Which folder should I target?");
    expect(done.workers).toEqual([]);
  });

  it("marks a worker blocked when its agent fails, while still reporting the other workers", async () => {
    const fakeAgentPath = path.join(ctx.server.config.repoRoot, "examples/agents/fake-agent.mjs");
    const wrapper = `import { execFileSync } from "node:child_process";
const prompt = process.argv.slice(2).join(" ");
if (prompt.includes("You are the coordinator") && !prompt.includes("__worker__")) {
  console.log(JSON.stringify({ workers: [
    { title: "Good worker", prompt: "__worker__ [file=good.txt] [content=good]" },
    { title: "Blocked worker", prompt: "__worker__ [file=../escape.txt] [content=bad]" }
  ] }));
} else {
  execFileSync(process.execPath, [${JSON.stringify(fakeAgentPath)}, ...process.argv.slice(2)], { stdio: "inherit" });
}
`;
    const command = scriptCommand(ctx.root, "wrapper-agent.mjs", wrapper);
    const agent = await post(ctx.server, "/api/agents", { name: "Wrapper", command });
    const started = await post(ctx.server, "/api/orchestrations", { projectId: project.id, task: "Two workers", agentConfigId: agent.body.agent.id });
    const done = await waitForOrchestration(started.body.orchestration.id, ["needs_review", "failed"]);
    expect(done.orchestration.status).toBe("needs_review");
    const good = done.workers.find((worker: any) => worker.title === "Good worker");
    const blocked = done.workers.find((worker: any) => worker.title === "Blocked worker");
    expect(good.status).toBe("done");
    expect(good.workspace.state).toBe("review");
    expect(blocked.status).toBe("blocked");
    expect(blocked.summary).toContain("Needs input");
    expect(blocked.workspace.state).toBe("needs_input");
    expect(fs.existsSync(path.join(blocked.workspace.path, "..", "escape.txt"))).toBe(false);
    expect(done.orchestration.result).toContain("Blocked worker — blocked");
  });

  it("completes the report when a worker finishes without file changes", async () => {
    const command = scriptCommand(ctx.root, "dupe-planner.mjs", 'console.log(JSON.stringify({ workers: [{ title: "Only", prompt: "__worker__ hi" }] }));\n');
    const agent = await post(ctx.server, "/api/agents", { name: "Dupe planner", command });
    const started = await post(ctx.server, "/api/orchestrations", { projectId: project.id, task: "One worker", agentConfigId: agent.body.agent.id });
    const done = await waitForOrchestration(started.body.orchestration.id, ["needs_review", "failed"]);
    // The worker runs the same script, which returns a JSON plan instead of changing files, so it settles without changes.
    expect(done.orchestration.status).toBe("needs_review");
    expect(done.workers).toHaveLength(1);
    expect(done.workers[0].status).toBe("done");
    expect(done.workers[0].summary).toBeTruthy();
    expect(done.workers[0].workspace.state).toBe("idle");
  });

  it("reconciles interrupted orchestrations and workers on startup", async () => {
    const now = new Date().toISOString();
    ctx.server.store.createOrchestration({
      id: "orch_interrupted",
      title: "Interrupted",
      task: "Was running",
      project_id: project.id,
      agent_config_id: "fake-agent",
      coordinator_workspace_id: null,
      status: "running",
      result: null,
      error: null,
      created_at: now,
      updated_at: now,
    });
    ctx.server.store.createOrchestrationWorker({ id: "worker_pending", orchestration_id: "orch_interrupted", workspace_id: null, title: "Pending", prompt: "p", position: 0, status: "pending", summary: null });
    ctx.server.store.createOrchestrationWorker({ id: "worker_done", orchestration_id: "orch_interrupted", workspace_id: null, title: "Done", prompt: "p", position: 1, status: "done", summary: "ok" });
    ctx.server.orchestrator.reconcileOnStartup();
    const detail = (await get(ctx.server, "/api/orchestrations/orch_interrupted")).body;
    expect(detail.orchestration.status).toBe("failed");
    expect(detail.orchestration.error).toBe("Server restarted before the orchestration finished.");
    expect(detail.workers.find((worker: any) => worker.id === "worker_pending")).toMatchObject({ status: "failed", summary: "Server restarted before the orchestration finished." });
    expect(detail.workers.find((worker: any) => worker.id === "worker_done")).toMatchObject({ status: "done", summary: "ok" });
  });

  it("keeps coordinator and worker histories separate from unrelated workspaces", async () => {
    const unrelated = await createWorkspace(ctx.server, project.id, { title: "Unrelated", initialMessage: "[nochange]" });
    await waitForWorkspace(ctx.server, unrelated.id, ["idle"]);
    const started = await post(ctx.server, "/api/orchestrations", { projectId: project.id, task: "Tiny task [workers=1]" });
    const done = await waitForOrchestration(started.body.orchestration.id, ["needs_review", "failed"]);
    expect(done.workers).toHaveLength(1);
    expect(done.workers[0].workspace.id).not.toBe(unrelated.id);
    expect(done.workers[0].workspace.parent_id).toBe(started.body.orchestration.coordinator_workspace_id);
    const unrelatedDetail = (await get(ctx.server, `/api/workspaces/${unrelated.id}`)).body;
    expect(unrelatedDetail.workspace.child_count).toBe(0);
    expect(unrelatedDetail.workspace.state).toBe("idle");
  });
});
