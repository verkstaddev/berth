#!/usr/bin/env node
// Deterministic stand-in for a coding agent. It never calls a model or network.
// Tokens in the prompt pick a behavior; see README "Fake agent".
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const prompt = process.argv.slice(2).join(" ").trim();
const root = fs.realpathSync(process.cwd());
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (line) => process.stdout.write(`${line}\n`);
const firstLine = (text, max = 90) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

function token(name) {
  const match = prompt.match(new RegExp(`\\[${name}(?:=([^\\]]*))?\\]`));
  if (!match) return null;
  return match[1] === undefined ? true : match[1];
}

function safePath(relative) {
  const cleaned = String(relative).replace(/\\/g, "/").replace(/^\/+/, "");
  const absolute = path.resolve(root, cleaned);
  if (absolute !== root && !absolute.startsWith(root + path.sep)) throw new Error(`Refusing to write outside the worktree: ${relative}`);
  return absolute;
}

function writeFile(relative, content) {
  const absolute = safePath(relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content.endsWith("\n") ? content : `${content}\n`);
  return relative;
}

function appendFile(relative, content) {
  const absolute = safePath(relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.appendFileSync(absolute, content.endsWith("\n") ? content : `${content}\n`);
  return relative;
}

function plannedFiles() {
  const files = [];
  const pattern = /\[file=([^\]]+)\](?:\s*\[content=([^\]]*)\])?/g;
  let match;
  while ((match = pattern.exec(prompt)) !== null) {
    files.push({ path: match[1].trim(), content: match[2] ?? `Updated by the fake agent: ${firstLine(prompt, 100)}` });
  }
  return files;
}

function commitIfAsked(message) {
  if (token("commit") === null) return;
  try {
    execFileSync("git", ["add", "-A"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["-c", "user.name=fake-agent", "-c", "user.email=fake-agent@localhost", "commit", "-m", `fake: ${message}`], {
      cwd: root,
      stdio: "ignore",
    });
    log("Committed the change on the workspace branch.");
  } catch {
    log("Nothing to commit.");
  }
}

function printUsage() {
  const resetsAt = "2030-01-01T00:00:00Z";
  log(`[berth:usage] {"metric":"tokens","used":1200,"limit":5000,"unit":"tokens","resetsAt":"${resetsAt}"}`);
  log(`usage: 42/100 requests (resets at ${resetsAt})`);
}

async function main() {
  const slow = token("slow");
  const stepDelay = slow === null ? 0 : typeof slow === "string" && Number(slow) > 0 ? Number(slow) : 300;
  const sleepToken = token("sleep");
  const pause = sleepToken === null ? 0 : typeof sleepToken === "string" ? Number(sleepToken) || 0 : 800;

  if (prompt.includes("You are the coordinator") && !prompt.includes("__worker__")) {
    const countMatch = prompt.match(/\[workers=(\d+)\]/);
    const maxMatch = prompt.match(/at most (\d+) workers/);
    const count = Math.max(1, Math.min(8, Number(countMatch?.[1] ?? maxMatch?.[1] ?? 2)));
    log("Coordinator is reading the task.");
    await sleep(stepDelay || 150);
    log(`Splitting the work into ${count} independent worker(s).`);
    await sleep(stepDelay || 150);
    const workers = Array.from({ length: count }, (_, index) => {
      const n = index + 1;
      return {
        title: `Worker ${n}: update worker-${n}.txt`,
        prompt: `__worker__ Update worker-${n}.txt with the result for part ${n} of this task. [file=worker-${n}.txt] [content=Result from worker ${n}]`,
      };
    });
    log("```json");
    log(JSON.stringify({ workers }, null, 2));
    log("```");
    return;
  }

  log(`Fake agent received: ${firstLine(prompt, 120)}`);

  if (token("ask") !== null) {
    await sleep(40);
    log("[berth:needs-input] I need the API key before I can continue.");
    return;
  }
  if (token("question") !== null) {
    await sleep(40);
    log("Should I use the staging or production config?");
    return;
  }
  if (pause > 0) {
    log("Working on it. No output until the next step.");
    await sleep(pause);
  }
  if (token("fail") !== null) {
    log("Something went wrong while applying the change.");
    process.exit(3);
  }
  if (token("usage") !== null) printUsage();

  if (stepDelay > 0) {
    log("Reading the project files.");
    await sleep(stepDelay);
    log("Planning the smallest useful change.");
    await sleep(stepDelay);
  }

  let files = plannedFiles();
  if (token("nochange") === null && files.length === 0) {
    files = [{ path: "agent-notes.md", content: `- ${firstLine(prompt, 100)}` }];
    log("Updating agent-notes.md with a note about the task.");
    appendFile(files[0].path, files[0].content);
    log("Changed agent-notes.md.");
  } else {
    for (const file of files) {
      log(`Updating ${file.path}.`);
      writeFile(file.path, file.content);
      log(`Changed ${file.path}.`);
    }
  }
  if (stepDelay > 0) await sleep(stepDelay);
  commitIfAsked(firstLine(prompt, 60));

  if (token("interactive") !== null) {
    const target = files[0]?.path ?? "agent-notes.md";
    log("Interactive session ready. Type a follow-up or 'exit'.");
    const rl = readline.createInterface({ input: process.stdin });
    for await (const raw of rl) {
      const line = raw.trim();
      if (!line) continue;
      if (line === "exit") break;
      if (token("nochange") === null) appendFile(target, `- follow-up: ${line}`);
      log(`Follow-up applied: ${line}`);
    }
    rl.close();
    process.stdin.pause();
    process.stdin.unref?.();
    log("Interactive session finished.");
    return;
  }

  log(token("nochange") !== null ? "Done. No files were changed." : "Done. The change is ready for review.");
}

main().catch((error) => {
  process.stderr.write(`Fake agent failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
