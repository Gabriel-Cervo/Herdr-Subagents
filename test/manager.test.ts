import { test, expect, vi } from "vitest";
import { SubagentManager } from "../src/manager.ts";
import { DEFAULT_SETTINGS } from "../src/settings.ts";
import { HerdrCommandAdapter, type HerdrAgentInfo, type PaneSplitPlacement } from "../src/herdr.ts";

const env = { HERDR_ENV: "1", HERDR_WORKSPACE_ID: "w1", HERDR_PANE_ID: "w1:p1" } as NodeJS.ProcessEnv;

class ProgressHerdr extends HerdrCommandAdapter {
  reads = 0;
  marker = "";
  promptTargets: string[] = [];
  readTargets: string[] = [];
  closeTargets: string[] = [];
  lastPrompt = "";
  promptStatus: HerdrAgentInfo["status"] = "idle";
  releasePrompt?: () => void;
  holdWait = false;
  releaseWait?: () => void;
  holdRead = false;
  releaseRead?: () => void;
  paneLookup = "w1:p2";
  paneLookupError = false;
  worktreeBranch = "";
  splitStarted = false;
  delaySplit = false;
  releaseSplit?: () => void;
  createStarted = false;
  delayCreate = false;
  releaseCreate?: () => void;

  constructor() {
    super(async () => ({ stdout: "{}", stderr: "", code: 0, killed: false }), env);
  }

  override assertAvailable(): string { return "w1:p1"; }
  override async splitPane(): Promise<{ paneId: string }> {
    this.splitStarted = true;
    if (this.delaySplit) await new Promise<void>((resolve) => { this.releaseSplit = resolve; });
    return { paneId: "w1:p2" };
  }
  override async createWorktree(_cwd: string, branch: string): Promise<any> {
    this.createStarted = true;
    if (this.delayCreate) await new Promise<void>((resolve) => { this.releaseCreate = resolve; });
    this.worktreeBranch = branch;
    return { paneId: "w1:wt", path: "/tmp/herdr-test-checkout", branch, workspaceId: "wt-workspace" };
  }
  override async openWorktree(worktreePath: string, _label: string): Promise<any> { return { paneId: "w1:wt", path: worktreePath, branch: this.worktreeBranch, workspaceId: "wt-workspace" }; }
  override async startAgent(): Promise<void> {}
  override async prompt(target: string, text: string): Promise<HerdrAgentInfo> {
    this.promptTargets.push(target);
    this.lastPrompt = text;
    this.marker = text.match(/(__PI_SUBAGENT_RESULT_[^\s]+__)/)?.[1] ?? "";
    await new Promise<void>((resolve) => { this.releasePrompt = resolve; });
    return { status: this.promptStatus, raw: {} };
  }
  override async wait(): Promise<HerdrAgentInfo> {
    if (this.holdWait) await new Promise<void>((resolve) => { this.releaseWait = resolve; });
    return { status: "idle", raw: {} };
  }
  override async agentPaneId(): Promise<string | undefined> {
    if (this.paneLookupError) throw new Error("agent lookup failed");
    return this.paneLookup;
  }
  override async read(target: string): Promise<string> {
    this.readTargets.push(target);
    if (this.holdRead) await new Promise<void>((resolve) => { this.releaseRead = resolve; });
    this.reads++;
    return this.reads === 1 ? "live terminal progress" : `${this.marker}\nfinal answer\n${this.marker}/`;
  }
  override async closePane(pane: string): Promise<boolean> { this.closeTargets.push(pane); return true; }
}

class LayoutHerdr extends HerdrCommandAdapter {
  placements: PaneSplitPlacement[] = [];
  swaps: Array<[string, string]> = [];
  private pane = 1;
  private markers = new Map<string, string>();
  private agentPanes = new Map<string, string>();
  private releases: Array<() => void> = [];
  constructor() { super(async () => ({ stdout: "{}", stderr: "", code: 0, killed: false }), env); }
  override assertAvailable(): string { return "w1:p1"; }
  override async splitPane(_cwd: string, placement: PaneSplitPlacement = { direction: "right" }): Promise<{ paneId: string }> { this.placements.push(placement); return { paneId: `w1:p${++this.pane}` }; }
  override async swapPanes(sourcePaneId: string, targetPaneId: string): Promise<void> { this.swaps.push([sourcePaneId, targetPaneId]); }
  override async startAgent(name: string, _kind: any, paneId: string): Promise<void> { this.agentPanes.set(name, paneId); }
  override async prompt(target: string, text: string): Promise<HerdrAgentInfo> {
    this.markers.set(target, text.match(/(__PI_SUBAGENT_RESULT_[^\s]+__)/)?.[1] ?? "");
    await new Promise<void>((resolve) => { this.releases.push(resolve); });
    return { status: "idle", raw: {} };
  }
  override async read(target: string): Promise<string> { const marker = this.markers.get(target) ?? ""; return `${marker}\nresult\n${marker}/`; }
  override async agentPaneId(target: string): Promise<string | undefined> { return this.agentPanes.get(target); }
  override async closePane(): Promise<boolean> { return true; }
  get waiting(): number { return this.releases.length; }
  releaseAll(): void { for (const release of this.releases.splice(0)) release(); }
}

class InstantHerdr extends HerdrCommandAdapter {
  private readonly markers = new Map<string, string>();
  private pane = 1;

  constructor() { super(async () => ({ stdout: "{}", stderr: "", code: 0, killed: false }), env); }
  override assertAvailable(): string { return "w1:p1"; }
  override async splitPane(): Promise<{ paneId: string }> { this.pane++; return { paneId: `w1:p${this.pane}` }; }
  override async startAgent(): Promise<void> {}
  override async prompt(target: string, text: string): Promise<HerdrAgentInfo> {
    this.markers.set(target, text.match(/(__PI_SUBAGENT_RESULT_[^\s]+__)/)?.[1] ?? "");
    return { status: "idle", raw: {} };
  }
  override async read(target: string): Promise<string> { const marker = this.markers.get(target) ?? ""; return `${marker}\nresult\n${marker}/`; }
  override async agentPaneId(): Promise<string | undefined> { return "w1:p2"; }
  override async closePane(): Promise<boolean> { return true; }
}

function testContext(model: any): any {
  return {
    cwd: process.cwd(),
    model,
    modelRegistry: { find: vi.fn(() => model), getAvailable: vi.fn(() => [model]) },
    isProjectTrusted: () => false,
    hasUI: false,
    ui: { notify: vi.fn(), confirm: vi.fn() },
    sessionManager: { buildContextEntries: () => [] },
  };
}

test("packs sibling Herdr agents into at most two panes per later column", async () => {
  const herdr = new LayoutHerdr();
  const manager = new SubagentManager({ on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn() } as any, testContext({ provider: "provider", id: "model" }), herdr);
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS, maxConcurrent: 6 }) };
  const runs = await Promise.all(Array.from({ length: 5 }, (_, index) => manager.launch({ prompt: `Inspect ${index}.`, description: `Inspect ${index}`, subagent_type: "Explore", run_in_background: true })));
  await vi.waitFor(() => expect(herdr.placements).toHaveLength(5));
  expect(herdr.placements).toEqual([
    { direction: "right" },
    { direction: "right" },
    { direction: "down", targetPaneId: "w1:p3" },
    { direction: "right" },
    { direction: "down", targetPaneId: "w1:p5" },
  ]);
  expect(herdr.swaps).toEqual([["w1:p4", "w1:p3"], ["w1:p6", "w1:p5"]]);
  await vi.waitFor(() => expect(herdr.waiting).toBe(5));
  herdr.releaseAll();
  await Promise.all(runs.map((run) => manager.result(run.id, true)));
  await manager.cleanup();
});

test("pane availability failures finalize the created record instead of leaving it queued", async () => {
  const herdr = new ProgressHerdr();
  herdr.assertAvailable = () => { throw new Error("not in Herdr"); };
  const manager = new SubagentManager({ on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn() } as any, testContext({ provider: "provider", id: "model" }), herdr);
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };
  await expect(manager.launch({ prompt: "Inspect.", description: "Inspect", subagent_type: "Explore" })).rejects.toThrow(/not in Herdr/);
  expect(manager.list()[0]).toMatchObject({ status: "failed", error: "not in Herdr" });
  await manager.cleanup();
});

test("runs configured headless Pi agents without creating a Herdr pane", async () => {
  const herdr = new ProgressHerdr();
  const model = { provider: "provider", id: "model" };
  const exec = vi.fn(async () => ({ stdout: "headless result\n", stderr: "", code: 0, killed: false }));
  const manager = new SubagentManager({ on: vi.fn(), sendMessage: vi.fn(), exec } as any, testContext(model), herdr);
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };
  (manager as any).getDefinition = () => ({ name: "headless", displayName: "Headless", description: "test", tools: ["read"], kind: "pi", execution: "foreground", enabled: true, prompt: "Be useful.", source: "global", legacyFields: [] });
  const result = await manager.launch({ prompt: "Inspect.", description: "Headless", subagent_type: "headless" });
  expect(result).toMatchObject({ status: "completed", output: "headless result", execution: "foreground", kind: "pi" });
  expect(exec).toHaveBeenCalledWith("env", expect.arrayContaining(["-u", "HERDR_PANE_ID", "pi", "--print", "Inspect."]), expect.objectContaining({ cwd: process.cwd() }));
  expect(herdr.splitStarted).toBe(false);
  await manager.cleanup();
});

test("configured headless background agents are scheduled and reported", async () => {
  const herdr = new ProgressHerdr();
  const model = { provider: "provider", id: "model" };
  let release!: () => void;
  const exec = vi.fn(async () => { await new Promise<void>((resolve) => { release = resolve; }); return { stdout: "done", stderr: "", code: 0, killed: false }; });
  const manager = new SubagentManager({ on: vi.fn(), sendMessage: vi.fn(), exec } as any, testContext(model), herdr);
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };
  (manager as any).getDefinition = () => ({ name: "headless", displayName: "Headless", description: "test", tools: ["read"], kind: "pi", execution: "background", enabled: true, prompt: "Be useful.", source: "global", legacyFields: [] });
  const changes = vi.fn(); manager.onRunsChanged(changes);
  const queued = await manager.launch({ prompt: "Inspect.", description: "Headless", subagent_type: "headless" });
  expect(queued).toMatchObject({ execution: "background" });
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  release();
  await expect(manager.result(queued.id, true)).resolves.toMatchObject({ status: "completed", output: "done" });
  expect(changes).toHaveBeenCalled();
  expect(herdr.splitStarted).toBe(false);
  await manager.cleanup();
});

test("forwards live Herdr terminal output through onUpdate", async () => {
  const herdr = new ProgressHerdr();
  const model = { provider: "provider", id: "model" };
  const pi = { on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn() } as any;
  const manager = new SubagentManager(pi, testContext(model), herdr);
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };

  const updates: Array<{ output: string; status: string }> = [];
  const runPromise = manager.launch(
    { prompt: "Inspect the repository.", description: "Inspect", subagent_type: "Explore" },
    (output, result) => updates.push({ output, status: result.status }),
  );

  const deadline = Date.now() + 2000;
  while (!updates.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(updates[0]).toMatchObject({ output: "live terminal progress", status: "running" });

  herdr.releasePrompt?.();
  const result = await runPromise;
  expect(result.status).toBe("completed");
  expect(result.output).toBe("final answer");
  expect(updates.at(-1)).toMatchObject({ output: "final answer", status: "running" });
  const updateCount = updates.length;
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(updates).toHaveLength(updateCount);
  await manager.cleanup();
});

test("stop waits for a delayed pane split and closes the exact returned pane", async () => {
  const herdr = new ProgressHerdr(); herdr.delaySplit = true;
  const manager = new SubagentManager({ on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn() } as any, testContext({ provider: "provider", id: "model" }), herdr);
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };
  const runPromise = manager.launch({ prompt: "Inspect.", description: "Inspect", subagent_type: "Explore" });
  await vi.waitFor(() => expect(herdr.splitStarted).toBe(true));
  const id = manager.list()[0].id;
  const stopPromise = manager.stop(id);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(herdr.closeTargets).toEqual([]);
  herdr.releaseSplit?.();
  await expect(stopPromise).resolves.toMatchObject({ status: "aborted" });
  await expect(runPromise).resolves.toMatchObject({ status: "aborted" });
  expect(herdr.closeTargets).toEqual(["w1:p2"]);
  await manager.cleanup();
});

test("shutdown waits for a delayed worktree create and closes its returned root pane", async () => {
  const herdr = new ProgressHerdr(); herdr.delayCreate = true;
  const model = { provider: "provider", id: "model" };
  const pi = { on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn(async (command: string, args: string[]) => command === "git"
    ? { stdout: args.includes("--show-toplevel") ? `${process.cwd()}\n` : args.includes("list") ? `worktree ${process.cwd()}\nHEAD abc123\nbranch refs/heads/main\n\nworktree /tmp/herdr-test-checkout\nHEAD abc123\nbranch refs/heads/${herdr.worktreeBranch}\n` : args.includes("status") ? "" : "abc123\n", stderr: "", code: 0, killed: false }
    : { stdout: "{}", stderr: "", code: 0, killed: false }) };
  const manager = new SubagentManager(pi as any, testContext(model), herdr);
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };
  const queued = await manager.launch({ prompt: "Modify.", description: "Modify", subagent_type: "reviewer", kind: "claude", run_in_background: true });
  await vi.waitFor(() => expect(herdr.createStarted).toBe(true));
  const cleanupPromise = manager.cleanup();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(herdr.closeTargets).toEqual([]);
  herdr.releaseCreate?.();
  await cleanupPromise;
  expect(manager.list().find((run) => run.id === queued.id)).toMatchObject({ status: "aborted", worktree: { path: "/tmp/herdr-test-checkout" } });
  expect(herdr.closeTargets).toEqual(["w1:wt"]);
});

test("does not emit progress after a background tool call returns", async () => {
  const herdr = new ProgressHerdr();
  const model = { provider: "provider", id: "model" };
  const manager = new SubagentManager({ on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn() } as any, testContext(model), herdr);
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };
  const updates: string[] = [];

  const queued = await manager.launch(
    { prompt: "Inspect the repository.", description: "Inspect", subagent_type: "Explore", run_in_background: true },
    (output) => updates.push(output),
  );
  const deadline = Date.now() + 2000;
  while (!herdr.releasePrompt && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(updates).toEqual([]);
  herdr.releasePrompt?.();
  const result = await manager.result(queued.id);
  expect(result.status).toBe("completed");
  expect(updates).toEqual([]);
  await manager.cleanup();
});

test("passes definition instructions to native Herdr kinds and uses the stable agent name", async () => {
  const herdr = new ProgressHerdr();
  const model = { provider: "provider", id: "model" };
  const pi = { on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn(async (command: string, args: string[]) => command === "git"
    ? { stdout: args.includes("--show-toplevel") ? `${process.cwd()}\n` : args.includes("list") ? `worktree ${process.cwd()}\nHEAD abc123\nbranch refs/heads/main\n\nworktree /tmp/herdr-test-checkout\nHEAD abc123\nbranch refs/heads/${herdr.worktreeBranch}\n` : args.includes("status") ? "" : "abc123\n", stderr: "", code: 0, killed: false }
    : { stdout: "{}", stderr: "", code: 0, killed: false }) };
  const manager = new SubagentManager(pi as any, testContext(model), herdr);
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };

  const runPromise = manager.launch({ prompt: "Review this change.", description: "Review", subagent_type: "reviewer", kind: "claude" });
  const deadline = Date.now() + 2000;
  while (!herdr.releasePrompt && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(herdr.promptTargets[0]).toMatch(/^subagent_/);
  expect(herdr.marker).toBeTruthy();
  herdr.releasePrompt?.();
  await expect(runPromise).resolves.toMatchObject({ status: "completed", output: expect.stringContaining("final answer"), worktree: expect.objectContaining({ branch: expect.stringContaining("run-"), state: "preserved" }) });
  expect(herdr.lastPrompt).toContain("Review the requested change");
  expect(herdr.lastPrompt).toContain("Review this change.");
  expect(herdr.readTargets.every((target) => target.startsWith("subagent_"))).toBe(true);
  await manager.cleanup();
});

test("resume kind overrides are per-call and read-only Pi resumes keep historical worktree metadata", async () => {
  const herdr = new ProgressHerdr(); herdr.paneLookup = "w1:wt";
  const model = { provider: "provider", id: "model" };
  const pi = { on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn(async (command: string, args: string[]) => command === "git"
    ? { stdout: args.includes("--show-toplevel") ? `${process.cwd()}\n` : args.includes("list") ? `worktree ${process.cwd()}\nHEAD abc123\nbranch refs/heads/main\n\nworktree /tmp/herdr-test-checkout\nHEAD abc123\nbranch refs/heads/${herdr.worktreeBranch}\n` : args.includes("status") ? "" : "abc123\n", stderr: "", code: 0, killed: false }
    : { stdout: "{}", stderr: "", code: 0, killed: false }) };
  const manager = new SubagentManager(pi as any, testContext(model), herdr);
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };
  const firstPromise = manager.launch({ prompt: "Inspect.", description: "Inspect", subagent_type: "Explore", kind: "claude" });
  await vi.waitFor(() => expect(herdr.releasePrompt).toBeDefined());
  herdr.releasePrompt?.(); herdr.releasePrompt = undefined;
  const first = await firstPromise;
  expect(first.worktree).toMatchObject({ state: "preserved" });

  herdr.paneLookup = "w1:p2";
  const resumedPromise = manager.launch({ prompt: "Continue read-only.", description: "Continue", subagent_type: "Explore", resume: first.id });
  await vi.waitFor(() => expect(herdr.releasePrompt).toBeDefined());
  expect((manager as any).records.get(first.id).effectiveKind).toBe("pi");
  expect((manager as any).records.get(first.id).currentWorktree).toBeUndefined();
  expect((manager as any).records.get(first.id).worktree.state).toBe("preserved");
  (herdr.releasePrompt as (() => void) | undefined)?.();
  await expect(resumedPromise).resolves.toMatchObject({ status: "completed", worktree: { state: "preserved" } });
  expect(herdr.closeTargets).toContain("w1:p2");
  await manager.cleanup();
});

test("allows an explicit re-approval after a project approval denial or revoke", async () => {
  const model = { provider: "provider", id: "model" };
  const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const context = { ...testContext(model), isProjectTrusted: () => true, hasUI: true, ui: { notify: vi.fn(), confirm } };
  const manager = new SubagentManager({ on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn() } as any, context, new ProgressHerdr());
  await expect(manager.approveProject()).resolves.toBe(false);
  await expect(manager.approveProject()).rejects.toThrow(/not approved/);
  manager.revokeProject();
  await expect(manager.approveProject(true)).resolves.toBe(true);
  expect(confirm).toHaveBeenCalledTimes(2);
});

test("smart join coordinates only background runs in the production manager", async () => {
  const sendMessage = vi.fn();
  const manager = new SubagentManager({ on: vi.fn(), sendMessage, exec: vi.fn() } as any, testContext({ provider: "provider", id: "model" }), new InstantHerdr());
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };
  (manager as any).startTurn();
  const background = await manager.launch({ prompt: "background", description: "Background", subagent_type: "Explore", run_in_background: true });
  await vi.waitFor(() => expect(manager.list().find((run) => run.id === background.id)?.status).toBe("completed"));
  await manager.launch({ prompt: "foreground", description: "Foreground", subagent_type: "Explore" });
  expect(sendMessage).not.toHaveBeenCalled();
  (manager as any).endTurn();
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(sendMessage.mock.calls[0][0].details.runs.map((run: { id: string }) => run.id)).toEqual([background.id]);
  await manager.cleanup();
});

test("reload refreshes definitions without stopping a live run", async () => {
  const herdr = new ProgressHerdr();
  const manager = new SubagentManager({ on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn() } as any, testContext({ provider: "provider", id: "model" }), herdr);
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };
  const runPromise = manager.launch({ prompt: "Inspect.", description: "Inspect", subagent_type: "Explore" });
  await vi.waitFor(() => expect(herdr.releasePrompt).toBeDefined());
  await manager.reload();
  expect(manager.list()[0].status).toBe("running");
  herdr.releasePrompt?.();
  await expect(runPromise).resolves.toMatchObject({ status: "completed" });
  await manager.cleanup();
});

test("does not trust an unknown Herdr lifecycle state as completion", async () => {
  const herdr = new ProgressHerdr();
  herdr.promptStatus = "unknown";
  const model = { provider: "provider", id: "model" };
  const manager = new SubagentManager({ on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn() } as any, testContext(model), herdr);
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };

  const runPromise = manager.launch({ prompt: "Inspect.", description: "Inspect", subagent_type: "Explore" });
  const deadline = Date.now() + 2000;
  while (!herdr.releasePrompt && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  herdr.releasePrompt?.();
  await expect(runPromise).resolves.toMatchObject({ status: "failed", error: expect.stringContaining("could not determine") });
  expect(herdr.closeTargets).toContain("w1:p2");
  await manager.cleanup();
});

test("foreground blocked runs return promptly while their lifecycle remains steerable", async () => {
  const herdr = new ProgressHerdr();
  herdr.promptStatus = "blocked";
  herdr.holdWait = true;
  const manager = new SubagentManager({ on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn() } as any, testContext({ provider: "provider", id: "model" }), herdr);
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };
  const launch = manager.launch({ prompt: "Inspect.", description: "Blocked", subagent_type: "Explore" });
  await vi.waitFor(() => expect(herdr.releasePrompt).toBeDefined());
  herdr.releasePrompt?.();
  await expect(launch).resolves.toMatchObject({ status: "blocked" });
  const run = manager.list()[0];
  expect(run.status).toBe("blocked");
  const stop = manager.stop(run.id);
  herdr.releaseWait?.();
  await expect(stop).resolves.toMatchObject({ status: "aborted" });
  await manager.cleanup();
});

test("resume does not retain a prior per-call model override", async () => {
  const parent = { provider: "provider", id: "parent" };
  const override = { provider: "provider", id: "override" };
  const ctx = testContext(parent);
  ctx.modelRegistry.find = vi.fn((_provider: string, id: string) => id === "override" ? override : parent);
  const manager = new SubagentManager({ on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn() } as any, ctx, new InstantHerdr());
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };
  const first = await manager.launch({ prompt: "Inspect.", description: "Inspect", subagent_type: "Explore", model: "provider/override" });
  expect(first.model).toBe("provider/override");
  const resumed = await manager.resume(first.id, "Continue.");
  expect(resumed.model).toBe("provider/parent");
  await manager.cleanup();
});

test("recreates the completion promise when a blocked run resumes", async () => {
  const herdr = new ProgressHerdr();
  herdr.promptStatus = "blocked";
  herdr.holdWait = true;
  herdr.holdRead = true;
  const manager = new SubagentManager({ on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn() } as any, testContext({ provider: "provider", id: "model" }), herdr);
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };

  const queued = await manager.launch({ prompt: "Approve and continue.", description: "Blocked", subagent_type: "Explore", run_in_background: true });
  await vi.waitFor(() => expect(herdr.releasePrompt).toBeDefined());
  herdr.releasePrompt?.();
  await vi.waitFor(() => expect(manager.list().find((run) => run.id === queued.id)?.status).toBe("blocked"));

  await vi.waitFor(() => expect(herdr.releaseWait).toBeDefined());
  herdr.releaseWait?.();
  await vi.waitFor(() => expect(manager.list().find((run) => run.id === queued.id)?.status).toBe("running"));
  await vi.waitFor(() => expect(herdr.releaseRead).toBeDefined());
  const resultPromise = manager.result(queued.id);
  let resolved = false;
  void resultPromise.then(() => { resolved = true; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(resolved).toBe(false);
  herdr.holdRead = false;
  herdr.releaseRead?.();
  await expect(resultPromise).resolves.toMatchObject({ status: "completed", output: "final answer" });
  await manager.cleanup();
});

test("fails closed when the agent pane cannot be reconfirmed after start", async () => {
  const herdr = new ProgressHerdr();
  herdr.paneLookupError = true;
  const manager = new SubagentManager({ on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn() } as any, testContext({ provider: "provider", id: "model" }), herdr);
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };

  const runPromise = manager.launch({ prompt: "Inspect.", description: "Inspect", subagent_type: "Explore" });
  await vi.waitFor(() => expect(herdr.releasePrompt).toBeDefined());
  herdr.releasePrompt?.();
  const result = await runPromise;
  expect(result.status).toBe("completed");
  expect(herdr.closeTargets).toEqual([]);
  expect(result.diagnostics).toMatch(/cleanup failed closed/);
  await manager.cleanup();
});

test("rejects launch after manager disposal", async () => {
  const manager = new SubagentManager({ on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn() } as any, testContext({ provider: "provider", id: "model" }), new InstantHerdr());
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };
  await manager.cleanup();
  await expect(manager.launch({ prompt: "late", description: "Late", subagent_type: "Explore" })).rejects.toThrow(/disposed/);
});

test("disposes completed turn groups after their runs are no longer needed", async () => {
  const manager = new SubagentManager({ on: vi.fn(), sendMessage: vi.fn(), exec: vi.fn() } as any, testContext({ provider: "provider", id: "model" }), new InstantHerdr());
  (manager as any).settings = { effective: () => ({ ...DEFAULT_SETTINGS }) };

  for (let index = 0; index < 20; index++) {
    (manager as any).startTurn();
    await manager.launch({ prompt: `Foreground ${index}`, description: "Foreground", subagent_type: "Explore" });
    (manager as any).endTurn();
  }
  expect((manager as any).groups.size).toBe(0);
  await manager.cleanup();
});
