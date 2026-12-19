import { git, parseGitHubRemote, remoteUrl } from "@berth/core";
import type { ServerConfig } from "./config.js";
import type { Store } from "./db.js";
import type { WorkspaceRow } from "./types.js";
import { AppError, asRecord, asString } from "./util.js";
import type { GitHubIntegration } from "./workspaces.js";

export interface GitHubIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  author: string;
  updatedAt: string;
  repository: string;
  projectId: string;
}

export interface GitHubPull {
  number: number;
  title: string;
  url: string;
  author: string;
  head: string;
  base: string;
  draft: boolean;
  repository: string;
  projectId: string;
}

export interface LinearIssue {
  id: string;
  identifier: string;
  title: string;
  description: string;
  url: string;
  state: string;
  updatedAt: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class IntegrationsService implements GitHubIntegration {
  constructor(
    private readonly store: Store,
    private readonly config: ServerConfig,
  ) {}

  getSetting(key: "github_token" | "linear_token" | string): string | undefined {
    const value = this.store.getSetting(key);
    return value && value.trim() !== "" ? value : undefined;
  }

  publicSettings(): { github: { configured: boolean }; linear: { configured: boolean } } {
    return {
      github: { configured: Boolean(this.getSetting("github_token")) },
      linear: { configured: Boolean(this.getSetting("linear_token")) },
    };
  }

  updateSettings(input: { githubToken?: string; linearToken?: string }): ReturnType<IntegrationsService["publicSettings"]> {
    if (input.githubToken !== undefined) {
      const token = asString(input.githubToken, "githubToken", { max: 500 })!.trim();
      if (token) this.store.setSetting("github_token", token);
      else this.store.deleteSetting("github_token");
    }
    if (input.linearToken !== undefined) {
      const token = asString(input.linearToken, "linearToken", { max: 500 })!.trim();
      if (token) this.store.setSetting("linear_token", token);
      else this.store.deleteSetting("linear_token");
    }
    return this.publicSettings();
  }

  private async requestJson<T>(url: string, init: RequestInit, label: string): Promise<T> {
    let response: Response;
    try {
      response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
    } catch (error) {
      throw new AppError(502, `${label} request failed: ${errorText(error)}`);
    }
    const text = await response.text();
    let data: unknown = null;
    try {
      data = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      data = null;
    }
    if (!response.ok) {
      const record = asRecord(data);
      const message = typeof record.message === "string" ? record.message : text.slice(0, 200) || response.statusText;
      throw new AppError(502, `${label} returned HTTP ${response.status}: ${message}`);
    }
    return data as T;
  }

  private githubHeaders(token: string): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "berth",
      "Content-Type": "application/json",
    };
  }

  /** Projects whose origin remote points at GitHub, one entry per distinct repository. */
  private async githubRepos(): Promise<{ projectId: string; owner: string; repo: string }[]> {
    const repos: { projectId: string; owner: string; repo: string }[] = [];
    const seen = new Set<string>();
    for (const project of this.store.listProjects()) {
      try {
        const remote = await remoteUrl(project.repo_path);
        const parsed = remote ? parseGitHubRemote(remote) : null;
        if (!parsed) continue;
        const key = `${parsed.owner}/${parsed.repo}`.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        repos.push({ projectId: project.id, owner: parsed.owner, repo: parsed.repo });
      } catch {
        // Missing or unreadable project folders are skipped; other projects still load.
      }
    }
    return repos;
  }

  async githubIssues(): Promise<{ configured: boolean; items: GitHubIssue[]; repositories: string[]; errors: string[] }> {
    const token = this.getSetting("github_token");
    if (!token) return { configured: false, items: [], repositories: [], errors: [] };
    const repos = await this.githubRepos();
    const items: GitHubIssue[] = [];
    const errors: string[] = [];
    let succeeded = 0;
    for (const { projectId, owner, repo } of repos) {
      try {
        const data = await this.requestJson<unknown[]>(
          `${this.config.githubApiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?state=open&per_page=50&sort=updated`,
          { headers: this.githubHeaders(token) },
          "GitHub issues",
        );
        succeeded += 1;
        for (const entry of Array.isArray(data) ? data : []) {
          const raw = asRecord(entry);
          if (raw.pull_request) continue;
          items.push({
            number: Number(raw.number),
            title: typeof raw.title === "string" ? raw.title : "",
            body: typeof raw.body === "string" ? raw.body : "",
            url: typeof raw.html_url === "string" ? raw.html_url : "",
            labels: Array.isArray(raw.labels)
              ? raw.labels.map((label) => (typeof label === "string" ? label : String(asRecord(label).name ?? ""))).filter(Boolean)
              : [],
            author: String(asRecord(raw.user).login ?? "unknown"),
            updatedAt: typeof raw.updated_at === "string" ? raw.updated_at : "",
            repository: `${owner}/${repo}`,
            projectId,
          });
        }
      } catch (error) {
        errors.push(`${owner}/${repo}: ${errorText(error)}`);
      }
    }
    // If every repository failed, surface the upstream error instead of an empty panel.
    if (succeeded === 0 && errors.length > 0) throw new AppError(502, errors.length === 1 ? errors[0]! : `GitHub issues failed for every repository: ${errors.join("; ")}`);
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { configured: true, items, repositories: repos.map((entry) => `${entry.owner}/${entry.repo}`), errors };
  }

  async githubPulls(): Promise<{ configured: boolean; items: GitHubPull[]; repositories: string[]; errors: string[] }> {
    const token = this.getSetting("github_token");
    if (!token) return { configured: false, items: [], repositories: [], errors: [] };
    const repos = await this.githubRepos();
    const items: GitHubPull[] = [];
    const errors: string[] = [];
    let succeeded = 0;
    for (const { projectId, owner, repo } of repos) {
      try {
        const data = await this.requestJson<unknown[]>(
          `${this.config.githubApiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&per_page=50&sort=updated`,
          { headers: this.githubHeaders(token) },
          "GitHub pull requests",
        );
        succeeded += 1;
        for (const entry of Array.isArray(data) ? data : []) {
          const raw = asRecord(entry);
          items.push({
            number: Number(raw.number),
            title: typeof raw.title === "string" ? raw.title : "",
            url: typeof raw.html_url === "string" ? raw.html_url : "",
            author: String(asRecord(raw.user).login ?? "unknown"),
            head: String(asRecord(raw.head).ref ?? ""),
            base: String(asRecord(raw.base).ref ?? ""),
            draft: Boolean(raw.draft),
            repository: `${owner}/${repo}`,
            projectId,
          });
        }
      } catch (error) {
        errors.push(`${owner}/${repo}: ${errorText(error)}`);
      }
    }
    if (succeeded === 0 && errors.length > 0) throw new AppError(502, errors.length === 1 ? errors[0]! : `GitHub pull requests failed for every repository: ${errors.join("; ")}`);
    return { configured: true, items, repositories: repos.map((entry) => `${entry.owner}/${entry.repo}`), errors };
  }

  async linearIssues(): Promise<{ configured: boolean; items: LinearIssue[] }> {
    const token = this.getSetting("linear_token");
    if (!token) return { configured: false, items: [] };
    const query = `query BerthIssues { issues(first: 50, orderBy: updatedAt) { nodes { id identifier title description url updatedAt state { name } } } }`;
    const data = await this.requestJson<{ data?: { issues?: { nodes?: unknown[] } }; errors?: { message?: string }[] }>(
      this.config.linearApiBase,
      {
        method: "POST",
        headers: { Authorization: token, "Content-Type": "application/json" },
        body: JSON.stringify({ query }),
      },
      "Linear issues",
    );
    if (Array.isArray(data?.errors) && data.errors.length > 0) {
      throw new AppError(502, `Linear returned an error: ${data.errors[0]?.message ?? "unknown error"}`);
    }
    const nodes = data?.data?.issues?.nodes;
    const items = (Array.isArray(nodes) ? nodes : []).map((entry) => {
      const raw = asRecord(entry);
      return {
        id: String(raw.id ?? ""),
        identifier: String(raw.identifier ?? ""),
        title: String(raw.title ?? ""),
        description: typeof raw.description === "string" ? raw.description : "",
        url: typeof raw.url === "string" ? raw.url : "",
        state: String(asRecord(raw.state).name ?? ""),
        updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
      };
    });
    return { configured: true, items };
  }

  async pushBranch(repoPath: string, branch: string, token: string): Promise<void> {
    if (!/^berth\/[a-z0-9][a-z0-9-]{0,47}$/.test(branch)) throw new AppError(400, "Refusing to push an unexpected branch name");
    const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
    try {
      // Pass the authorization header through git's environment config so the token never appears in argv.
      await git(["push", "origin", `${branch}:${branch}`], repoPath, {
        env: {
          ...process.env,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "http.extraHeader",
          GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
        },
      });
    } catch (error) {
      throw new AppError(502, `git push failed: ${errorText(error)}`);
    }
  }

  async openPullRequest(input: {
    owner: string;
    repo: string;
    head: string;
    base: string;
    title: string;
    body: string;
    token: string;
  }): Promise<{ url: string; number: number }> {
    const data = await this.requestJson<{ html_url?: string; number?: number }>(
      `${this.config.githubApiBase}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/pulls`,
      {
        method: "POST",
        headers: this.githubHeaders(input.token),
        body: JSON.stringify({ title: input.title, body: input.body, head: input.head, base: input.base }),
      },
      "GitHub pull request",
    );
    if (!data?.html_url || typeof data.number !== "number") throw new AppError(502, "GitHub did not return a pull request URL");
    return { url: data.html_url, number: data.number };
  }

  private async repoForWorkspace(workspace: WorkspaceRow): Promise<{ owner: string; repo: string; token: string }> {
    const token = this.getSetting("github_token");
    if (!token) throw new AppError(400, "Add a GitHub token in Settings first.");
    const project = this.store.getProject(workspace.project_id);
    if (!project) throw new AppError(404, "Project not found");
    const remote = await remoteUrl(project.repo_path);
    const parsed = remote ? parseGitHubRemote(remote) : null;
    if (!parsed) throw new AppError(400, "The project has no GitHub origin remote.");
    return { ...parsed, token };
  }

  async failingChecks(workspace: WorkspaceRow): Promise<string> {
    if (!workspace.pr_url || !workspace.pr_number) throw new AppError(400, "Workspace has no linked pull request.");
    const { owner, repo, token } = await this.repoForWorkspace(workspace);
    let sha = workspace.head_sha;
    try {
      sha = (await git(["rev-parse", "HEAD"], workspace.path)).stdout.trim();
    } catch {
      // Fall back to the stored head SHA if the worktree is unavailable.
    }
    if (!sha) throw new AppError(400, "No commit SHA is available for this workspace.");
    const data = await this.requestJson<{ check_runs?: unknown[] }>(
      `${this.config.githubApiBase}/repos/${owner}/${repo}/commits/${sha}/check-runs?per_page=100`,
      { headers: this.githubHeaders(token) },
      "GitHub check runs",
    );
    const failing = (Array.isArray(data?.check_runs) ? data.check_runs : [])
      .map((entry) => asRecord(entry))
      .filter((run) => ["failure", "timed_out", "cancelled", "action_required", "startup_failure"].includes(String(run.conclusion)));
    if (failing.length === 0) return "";
    return failing
      .map((run) => {
        const output = asRecord(run.output);
        const detail = String(output.summary ?? output.text ?? output.title ?? "").replace(/\s+/g, " ").slice(0, 600);
        return `- ${String(run.name ?? "check")}: ${String(run.conclusion)}${detail ? ` — ${detail}` : ""}${typeof run.details_url === "string" ? ` (${run.details_url})` : ""}`;
      })
      .join("\n")
      .slice(0, 8000);
  }

  async pullRequestComments(workspace: WorkspaceRow): Promise<string> {
    if (!workspace.pr_url || !workspace.pr_number) throw new AppError(400, "Workspace has no linked pull request.");
    const { owner, repo, token } = await this.repoForWorkspace(workspace);
    const base = `${this.config.githubApiBase}/repos/${owner}/${repo}`;
    const [review, issue] = await Promise.all([
      this.requestJson<unknown[]>(`${base}/pulls/${workspace.pr_number}/comments?per_page=100`, { headers: this.githubHeaders(token) }, "GitHub review comments"),
      this.requestJson<unknown[]>(`${base}/issues/${workspace.pr_number}/comments?per_page=100`, { headers: this.githubHeaders(token) }, "GitHub issue comments"),
    ]);
    const blocks: string[] = [];
    for (const entry of Array.isArray(review) ? review : []) {
      const raw = asRecord(entry);
      const where = typeof raw.path === "string" ? ` on ${raw.path}${typeof raw.line === "number" ? `:${raw.line}` : ""}` : "";
      blocks.push(`Review comment by ${String(asRecord(raw.user).login ?? "unknown")}${where}:\n${String(raw.body ?? "").trim().slice(0, 1200)}`);
    }
    for (const entry of Array.isArray(issue) ? issue : []) {
      const raw = asRecord(entry);
      blocks.push(`PR comment by ${String(asRecord(raw.user).login ?? "unknown")}:\n${String(raw.body ?? "").trim().slice(0, 1200)}`);
    }
    return blocks.join("\n\n").slice(0, 9000);
  }
}
