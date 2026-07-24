import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, test } from "vitest";
import { HerdrCommandAdapter, herdrWorktree } from "../src/herdr.ts";
import { classifyRunIsolation, GitWorktreeAdapter, isReadOnlyPiRun, requiresWorktree, worktreeHandoff } from "../src/worktree.ts";

const env = { HERDR_ENV: "1", HERDR_WORKSPACE_ID: "caller", HERDR_PANE_ID: "caller:p" } as NodeJS.ProcessEnv;
const response = {
  result: {
    root_pane: { pane_id: "w9:p3" },
    workspace: { workspace_id: "w9", worktree: { checkout_path: "/tmp/checkout" } },
    worktree: { branch: "herdr/subagent/run-1-random", path: "/tmp/checkout", open_workspace_id: "w9" },
  },
};

test("uses the installed Herdr worktree create/open argv and parses identities", async () => {
  const calls: string[][] = [];
  const adapter = new HerdrCommandAdapter(async (_command, args) => {
    calls.push(args);
    return { stdout: JSON.stringify(response), stderr: "", code: 0, killed: false };
  }, env);
  await expect(adapter.createWorktree("/repo", "herdr/subagent/run-1-random", "abc", "subagent run-1")).resolves.toEqual({ paneId: "w9:p3", path: "/tmp/checkout", branch: "herdr/subagent/run-1-random", workspaceId: "w9", openWorkspaceId: "w9" });
  await adapter.openWorktree("/tmp/checkout", "subagent run-1");
  expect(calls).toEqual([
    ["worktree", "create", "--cwd", "/repo", "--branch", "herdr/subagent/run-1-random", "--base", "abc", "--label", "subagent run-1", "--no-focus", "--json"],
    ["worktree", "open", "--path", "/tmp/checkout", "--label", "subagent run-1", "--no-focus", "--json"],
  ]);
  expect(herdrWorktree(response)).toMatchObject({ paneId: "w9:p3", branch: "herdr/subagent/run-1-random" });
});

describe("run isolation classification", () => {
  test.each([
    ["pi", ["read", "grep", "find", "ls"], "read-only"],
    ["pi", ["read", "bash"], "worktree"],
    ["pi", ["edit"], "worktree"],
    ["pi", [], "read-only"],
    ["claude", ["read", "grep", "find", "ls"], "worktree"],
  ] as const)("classifies %s with %j as %s", (kind, tools, expected) => {
    expect(classifyRunIsolation(kind, tools)).toBe(expected);
    expect(requiresWorktree(kind, tools)).toBe(expected === "worktree");
    expect(isReadOnlyPiRun(kind, tools)).toBe(expected === "read-only");
  });
});

test("creates a headless worktree branch without opening Herdr", async () => {
  const root = path.join(tmpdir(), `headless-worktree-${Date.now()}-${Math.random().toString(36).slice(2)}`, "repo");
  const checkout = path.join(path.dirname(root), ".herdr-worktrees", "repo", "run-1");
  await mkdir(root, { recursive: true });
  const calls: string[][] = [];
  const adapter = new GitWorktreeAdapter(async (_command, args) => {
    calls.push(args);
    if (args[0] === "worktree" && args[1] === "list") return { stdout: `worktree ${root}\nHEAD base\nbranch refs/heads/main\n\nworktree ${checkout}\nHEAD base\nbranch refs/heads/herdr/subagent/run-1\n`, stderr: "", code: 0, killed: false };
    return { stdout: "", stderr: "", code: 0, killed: false };
  });
  await adapter.createHeadless(root, checkout, "herdr/subagent/run-1", "base");
  expect(calls[0]).toEqual(["worktree", "add", "-b", "herdr/subagent/run-1", checkout, "base"]);
  await rm(path.dirname(root), { recursive: true, force: true });
});

test("verifies checkout and branch registration authoritatively", async () => {
  const adapter = new GitWorktreeAdapter(async () => ({ stdout: "worktree /repo\nHEAD base\nbranch refs/heads/main\n\nworktree /tmp/checkout\nHEAD head\nbranch refs/heads/herdr/subagent/run-1\n", stderr: "", code: 0, killed: false }));
  await expect(adapter.assertRegistered("/repo", "/tmp/checkout", "herdr/subagent/run-1")).resolves.toBeUndefined();
  await expect(adapter.assertRegistered("/repo", "/tmp/checkout", "wrong")).rejects.toThrow(/expected branch/);
});

test("cleanup refuses a checkout whose branch no longer matches", async () => {
  const calls: string[][] = [];
  const adapter = new GitWorktreeAdapter(async (_command, args) => {
    calls.push(args);
    if (args[0] === "worktree" && args[1] === "list") return { stdout: "worktree /repo\nHEAD root\nbranch refs/heads/main\n\nworktree /tmp/checkout\nHEAD child\nbranch refs/heads/other\n", stderr: "", code: 0, killed: false };
    return { stdout: "", stderr: "", code: 0, killed: false };
  });
  await expect(adapter.removeClean("/repo", "/tmp/checkout", "expected")).rejects.toThrow(/expected/);
  expect(calls.some((args) => args[0] === "worktree" && args[1] === "remove")).toBe(false);
});

test("safe cleanup checks status and never force-removes", async () => {
  const root = path.join(tmpdir(), `herdr-worktree-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const checkout = path.join(root, "checkout");
  await mkdir(checkout, { recursive: true });
  const calls: string[][] = [];
  const adapter = new GitWorktreeAdapter(async (_command, args) => {
    calls.push(args);
    if (args[0] === "worktree" && args[1] === "list") return { stdout: `worktree ${root}\nHEAD root\n\nworktree ${checkout}\nHEAD child\nbranch refs/heads/expected\n`, stderr: "", code: 0, killed: false };
    if (args[0] === "worktree" && args[1] === "remove") await rm(checkout, { recursive: true });
    return { stdout: "", stderr: "", code: 0, killed: false };
  });
  await adapter.removeClean(root, checkout, "expected");
  expect(calls.at(-1)).toEqual(["worktree", "remove", checkout]);
  expect(calls.flat()).not.toContain("--force");
  await rm(root, { recursive: true, force: true });
});

test("worktree handoff is explicit and bounded", () => {
  const text = worktreeHandoff({ repoRoot: "/repo", path: "/repo-wt", branch: "branch", baseCommit: "base", headCommit: "head", dirty: true, state: "preserved" });
  expect(text).toContain("/repo-wt");
  expect(text).toContain("Only the orchestrator may merge");
  expect(text).toContain("dirty");
});
