import { access, lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import { truncate } from "./util.ts";
import type { HerdrExec, HerdrExecOptions } from "./herdr.ts";

export const READ_ONLY_PI_TOOLS = ["read", "grep", "find", "ls"] as const;
export type WorktreeState = "creating" | "active" | "preserved" | "removed" | "failed";

export interface WorktreeMetadata {
  repoRoot: string;
  path: string;
  branch: string;
  baseCommit: string;
  headCommit?: string;
  dirty: boolean;
  state: WorktreeState;
  /** False means no Herdr create/open request has begun yet. */
  creationStarted?: boolean;
  workspaceId?: string;
}

/** Pi is read-only only when every effective definition tool is an inspection tool. */
export function classifyRunIsolation(kind: string, tools: readonly string[]): "read-only" | "worktree" {
  return kind === "pi" && tools.every((tool) => (READ_ONLY_PI_TOOLS as readonly string[]).includes(tool)) ? "read-only" : "worktree";
}
export const requiresWorktree = (kind: string, tools: readonly string[]): boolean => classifyRunIsolation(kind, tools) === "worktree";
export const isReadOnlyPiRun = (kind: string, tools: readonly string[]): boolean => classifyRunIsolation(kind, tools) === "read-only";

export interface GitSnapshot { headCommit: string; dirty: boolean; }
export type GitExec = (command: string, args: string[], options?: HerdrExecOptions) => Promise<{ stdout: string; stderr: string; code: number; killed: boolean }>;

export class GitWorktreeAdapter {
  constructor(private readonly exec: GitExec) {}

  private async run(args: string[], cwd?: string): Promise<string> {
    const result = await this.exec("git", args, cwd ? { cwd } : undefined);
    if (result.code !== 0) throw new Error(result.stderr || result.stdout || `git ${args.join(" ")} failed`);
    return result.stdout.trim();
  }

  async captureBase(cwd: string): Promise<{ repoRoot: string; baseCommit: string }> {
    try {
      const repoRoot = path.resolve(await this.run(["rev-parse", "--show-toplevel"], cwd));
      const baseCommit = await this.run(["rev-parse", "HEAD"], cwd);
      if (!repoRoot || !baseCommit) throw new Error("Git returned an empty repository root or HEAD.");
      return { repoRoot, baseCommit };
    } catch (error) {
      throw new Error(`Write-capable subagents require a Git repository: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  async assertRegistered(repoRoot: string, worktreePath: string, branch: string): Promise<void> {
    const listed = await this.run(["worktree", "list", "--porcelain"], path.resolve(repoRoot));
    const entries = listed.split(/\r?\n\r?\n/).map((block) => {
      const lines = block.split(/\r?\n/);
      const checkout = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
      const branchRef = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length);
      return { checkout: checkout ? path.resolve(checkout) : undefined, branch: branchRef?.replace(/^refs\/heads\//, "") };
    });
    const match = entries.find((entry) => entry.checkout === path.resolve(worktreePath));
    if (!match || match.branch !== branch) throw new Error(`Worktree '${worktreePath}' is not registered on expected branch '${branch}' in '${repoRoot}'.`);
  }

  async hasBranch(repoRoot: string, branch: string): Promise<boolean> {
    try { await this.run(["show-ref", "--verify", `refs/heads/${branch}`], path.resolve(repoRoot)); return true; }
    catch { return false; }
  }

  /** Create a retained worktree without opening a terminal pane. */
  async createHeadless(repoRoot: string, worktreePath: string, branch: string, base: string, branchExists = false): Promise<void> {
    const root = path.resolve(repoRoot);
    const checkout = path.resolve(worktreePath);
    if (checkout === root) throw new Error("Refusing to create a worktree over the parent checkout.");
    const parent = path.dirname(checkout);
    const container = path.join(path.dirname(root), ".herdr-worktrees");
    const containerStat = await lstat(container).catch(() => undefined);
    if (containerStat?.isSymbolicLink() || (containerStat && !containerStat.isDirectory())) throw new Error("Refusing to create a worktree through a symlinked or non-directory container.");
    await mkdir(parent, { recursive: true });
    const parentStat = await lstat(parent);
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw new Error("Refusing to create a worktree through a symlinked or non-directory path.");
    await this.run(branchExists ? ["worktree", "add", checkout, branch] : ["worktree", "add", "-b", branch, checkout, base], root);
    await this.assertRegistered(root, checkout, branch);
  }

  async inspect(worktreePath: string): Promise<GitSnapshot> {
    const headCommit = await this.run(["-C", worktreePath, "rev-parse", "HEAD"]);
    const status = await this.run(["-C", worktreePath, "status", "--porcelain", "--untracked-files=all"]);
    return { headCommit, dirty: status.length > 0 };
  }

  async removeClean(repoRoot: string, worktreePath: string, expectedBranch: string): Promise<void> {
    const root = path.resolve(repoRoot);
    const checkout = path.resolve(worktreePath);
    if (checkout === root) throw new Error("Refusing to remove the parent checkout.");
    // Read and validate identity as close as possible to the destructive command.
    // Do not accept a path that has been recycled onto another branch.
    const listed = await this.run(["worktree", "list", "--porcelain"], root);
    const entries = listed.split(/\r?\n\r?\n/).map((block) => {
      const lines = block.split(/\r?\n/);
      const checkoutPath = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
      const branch = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length).replace(/^refs\/heads\//, "");
      return { path: checkoutPath ? path.resolve(checkoutPath) : undefined, branch };
    });
    const entry = entries.find((candidate) => candidate.path === checkout);
    if (!entry) throw new Error("Refusing to remove a checkout not registered to the owning repository.");
    if (entry.branch !== expectedBranch) throw new Error(`Refusing to remove checkout '${worktreePath}' on branch '${entry.branch ?? "unknown"}'; expected '${expectedBranch}'.`);
    const snapshot = await this.inspect(checkout);
    if (snapshot.dirty) throw new Error("Refusing to remove a dirty worktree; merge or preserve its changes first.");
    // Recheck identity after inspection, immediately before removal, because an
    // external actor could recycle the checkout while status was being read.
    const confirmed = (await this.run(["worktree", "list", "--porcelain"], root)).split(/\r?\n\r?\n/).map((block) => {
      const lines = block.split(/\r?\n/);
      const checkoutPath = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
      const branch = lines.find((line) => line.startsWith("branch "))?.slice("branch ".length).replace(/^refs\/heads\//, "");
      return { path: checkoutPath ? path.resolve(checkoutPath) : undefined, branch };
    }).find((candidate) => candidate.path === checkout);
    if (!confirmed || confirmed.branch !== expectedBranch) throw new Error(`Refusing to remove checkout '${worktreePath}': registered path or expected branch changed.`);
    // Deliberately no --force: Git must protect uncommitted work and the branch remains.
    await this.run(["worktree", "remove", checkout], root);
    try { await access(checkout); throw new Error("Git reported success but the worktree checkout still exists."); } catch (error: any) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
}

export function worktreeHandoff(metadata: WorktreeMetadata): string {
  const head = metadata.headCommit || "unknown";
  const dirty = metadata.dirty ? "dirty (preserve; do not remove)" : "clean";
  const instructions = metadata.state === "removed"
    ? "The checkout was safely removed; the branch was retained."
    : `Only the orchestrator may merge this branch. Review it, then merge from the parent checkout (for example: git -C ${JSON.stringify(metadata.repoRoot)} merge ${JSON.stringify(metadata.branch)}). After a successful merge, remove only the clean checkout with /agents Cleanup checkout or git worktree remove; never force-remove it.`;
  return truncate([
    "Orchestrator worktree handoff:",
    `- repository: ${metadata.repoRoot}`,
    `- checkout: ${metadata.path || "not created"}`,
    `- branch: ${metadata.branch}`,
    `- base: ${metadata.baseCommit}`,
    `- head: ${head}`,
    `- state: ${metadata.state}; ${dirty}`,
    `- instructions: ${instructions}`,
  ].join("\n"), 3000);
}
