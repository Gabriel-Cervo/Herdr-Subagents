import { access } from "node:fs/promises";
import { join } from "node:path";
import { Container, matchesKey, Key, type SelectItem, SelectList, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { BorderedLoader, DynamicBorder, type ExtensionAPI, type ExtensionContext, type ToolDefinition, getAgentDir } from "@earendil-works/pi-coding-agent";
import { SubagentManager, agentSchema, resultSchema, steerSchema } from "./manager.ts";
import { AGENT_TOOL_PROMPT_GUIDELINES, AGENT_TOOL_PROMPT_SNIPPET, buildAgentToolDescription } from "./agent-tool-metadata.ts";
import { agentResultViewModel, runFooterStatus, statusColorRole, statusIcon, SubagentNotificationComponent, ThemedLines, type ThemedLine } from "./rendering.ts";
import { THINKING_LEVELS, type AgentExecutionMode, type AgentRequest, type RunResult, type ThinkingLevel } from "./types.ts";
import { generateAgentDefinition } from "./agent-definition.ts";
import { writeDefinitionFile } from "./definition-files.ts";
import type { HerdrKind } from "./herdr.ts";

export { AGENT_TOOL_DESCRIPTION, AGENT_TOOL_PROMPT_GUIDELINES, AGENT_TOOL_PROMPT_SNIPPET } from "./agent-tool-metadata.ts";

function asError(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function formatDuration(ms: number): string {
  if (ms === 0) return "disabled";
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  if (ms % 1_000 === 0) return `${ms / 1_000}s`;
  return `${ms}ms`;
}
function outputText(result: RunResult, verbose = false): string {
  const output = result.output || result.partialOutput || result.error || `(run ${result.id}: ${result.status})`;
  if (verbose) return `[${result.id}] ${result.agent} (${result.status}, model ${result.model} via ${result.modelSource}, ${result.prompts} prompts)\n${output}`;
  if (result.status === "blocked" || result.status === "failed" || result.status === "aborted") return `[${result.id}] ${result.agent} (${result.status})\n${output}${result.status === "blocked" ? `\nUse this run ID with steer_subagent after resolving the interaction.` : ""}`;
  return output;
}
function requireManager(manager: SubagentManager | undefined): SubagentManager { if (!manager) throw new Error("Subagent manager is not initialized."); return manager; }
function failedRunMessage(result: RunResult): string {
  const partial = result.output || result.partialOutput;
  const diagnostics = result.diagnostics ? `\n\nDiagnostics:\n${result.diagnostics.slice(0, 2000)}` : "";
  return `Subagent ${result.agent} (${result.id}) ${result.status}: ${result.error || `No result was produced.`}${partial ? `\n\nPartial output:\n${partial}` : ""}${diagnostics}`;
}

function resultText(result: any): string {
  return result?.content?.filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n") ?? "";
}

function renderRunResult(result: any, options: { isPartial: boolean }, theme: any, context: any): Text {
  const view = agentResultViewModel(result?.details, resultText(result), options.isPartial, context.isError, context.args?.subagent_type);
  const icon = theme.fg(statusColorRole(view.status), statusIcon(view.status));
  const name = theme.fg("toolTitle", theme.bold(view.agent));
  const status = theme.fg(statusColorRole(view.status), view.status);
  const meta = result?.details?.id
    ? theme.fg("dim", ` ${result.details.id} · ${result.details.model ?? "model?"} · ${result.details.prompts ?? 0} prompts`)
    : "";

  if (view.loading) return new Text(`${icon} ${name} ${theme.fg("warning", "running")}${meta}`, 0, 0);
  if (view.error || view.status === "failed" || view.status === "aborted") {
    return new Text(`${icon} ${name} ${status}${meta}\n${theme.fg("error", view.error || `Subagent ${view.status}.`)}`, 0, 0);
  }
  const output = view.output || "(no output)";
  return new Text(`${icon} ${name} ${status}${meta}\n${theme.fg("toolOutput", output.slice(0, 500))}`, 0, 0);
}

interface DetailedChoice {
  value: string;
  label: string;
  details: ThemedLine[];
}

async function selectDetailed(ctx: ExtensionContext, title: string, choices: DetailedChoice[]): Promise<string | undefined> {
  if (choices.length === 0) {
    ctx.ui.notify(`No ${title.toLocaleLowerCase()} available.`, "info");
    return undefined;
  }

  return ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
    const container = new Container();
    container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
    container.addChild(new ThemedLines(theme, [[{ text: title, role: "accent", bold: true }]]));

    const items: SelectItem[] = choices.map(({ value, label }) => ({ value, label }));
    const list = new SelectList(items, Math.min(items.length, 10), {
      selectedPrefix: (text) => theme.fg("accent", text),
      selectedText: (text) => theme.fg("accent", text),
      description: (text) => theme.fg("muted", text),
      scrollInfo: (text) => theme.fg("dim", text),
      noMatch: (text) => theme.fg("warning", text),
    }, { minPrimaryColumnWidth: 20, maxPrimaryColumnWidth: 48 });
    container.addChild(list);

    const details = new ThemedLines(theme);
    const showDetails = (value: string) => {
      const choice = choices.find((candidate) => candidate.value === value);
      details.setLines(choice ? choice.details : []);
    };
    showDetails(choices[0].value);
    container.addChild(details);
    container.addChild(new ThemedLines(theme, [[{ text: "↑↓ navigate • enter select • esc back", role: "dim" }]]));
    container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));

    list.onSelectionChange = (item) => { showDetails(item.value); tui.requestRender(); };
    list.onSelect = (item) => done(item.value);
    list.onCancel = () => done(undefined);

    return {
      render: (width: number) => container.render(width),
      invalidate: () => container.invalidate(),
      handleInput: (data: string) => { list.handleInput(data); tui.requestRender(); },
    };
  });
}

async function verifyAgent(ctx: ExtensionContext, manager: SubagentManager, name: string, prompt: string): Promise<void> {
  ctx.ui.notify(`Running test prompt for “${name}”…`, "info");
  const started = await manager.launch({ prompt, description: `Verify ${name}`, subagent_type: name, run_in_background: false });
  const verified = started.status === "queued" || started.status === "running" ? await manager.result(started.id, true) : started;
  ctx.ui.notify(verified.status === "completed" ? `Agent “${name}” passed its test prompt.` : `Agent “${name}” test ended ${verified.status}: ${verified.error ?? "no result"}`, verified.status === "completed" ? "info" : "warning");
}

async function createAgent(ctx: ExtensionContext, manager: SubagentManager, refreshAgentTool: () => void, startRoutingTest: (name: string, prompt: string, ctx: ExtensionContext) => boolean): Promise<boolean> {
  const name = (await ctx.ui.input("Agent name", "e.g. reviewer"))?.trim();
  if (!name) return false;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) throw new Error("Agent names must be 1–64 characters and use only letters, numbers, dots, underscores, or hyphens.");
  const purpose = (await ctx.ui.input("Agent purpose", "What substantial work should this agent handle?"))?.trim();
  if (!purpose) return false;
  if (!ctx.model) throw new Error("A current Pi model is required to create an agent.");

  let generationError: unknown;
  const generated = ctx.hasUI
    ? await ctx.ui.custom<Awaited<ReturnType<typeof generateAgentDefinition>> | null>((tui, theme, _keybindings, done) => {
      const loader = new BorderedLoader(tui, theme, `Generating ${name} with ${ctx.model!.id}...`);
      loader.onAbort = () => done(null);
      generateAgentDefinition(name, purpose, ctx.model!, {
        getApiKeyAndHeaders: (model) => ctx.modelRegistry.getApiKeyAndHeaders(model),
        signal: loader.signal,
      }).then(done).catch((error) => { generationError = error; done(null); });
      return loader;
    })
    : await generateAgentDefinition(name, purpose, ctx.model, {
      getApiKeyAndHeaders: (model) => ctx.modelRegistry.getApiKeyAndHeaders(model),
      signal: ctx.signal,
    });
  if (!generated) {
    if (generationError) throw generationError;
    ctx.ui.notify("Agent creation cancelled.", "info");
    return false;
  }
  const harnessChoice = await ctx.ui.select("Agent harness", ["Pi", "Claude", "Cancel"]);
  if (!harnessChoice || harnessChoice === "Cancel") return false;
  const kind: HerdrKind = harnessChoice === "Claude" ? "claude" : "pi";
  const executionChoice = await ctx.ui.select("Execution", ["Herdr pane", "Headless background", "Headless foreground", "Cancel"]);
  if (!executionChoice || executionChoice === "Cancel") return false;
  const execution: AgentExecutionMode = executionChoice === "Herdr pane" ? "pane" : executionChoice === "Headless background" ? "background" : "foreground";
  let model: string | undefined;
  if (kind === "pi") {
    const models = ctx.modelRegistry.getAvailable();
    const selected = await ctx.ui.select("Agent model", ["Inherit/default", ...models.map((item) => `${item.provider}/${item.id}`), "Cancel"]);
    if (!selected || selected === "Cancel") return false;
    model = selected === "Inherit/default" ? undefined : selected;
  } else {
    model = (await ctx.ui.input("Claude model", "Optional alias or full model ID; blank uses Claude default"))?.trim() || undefined;
  }
  const thinking = await ctx.ui.select("Thinking level", [generated.thinking, ...THINKING_LEVELS.filter((level) => level !== generated.thinking)]) as ThinkingLevel | undefined;
  if (!thinking) return false;
  // Trusted projects use project scope automatically; untrusted projects never
  // write project files. Approval remains an explicit safety gate for execution.
  const isProject = ctx.isProjectTrusted();
  if (isProject && !(await manager.approveProject())) return false;
  const selectedSource = isProject ? "project" : "global";
  const existing = manager.definitionsForUI().find((agent) => agent.name.toLocaleLowerCase() === name.toLocaleLowerCase());
  const defaultPath = join(isProject ? manager.projectAgentsDir() : join(getAgentDir(), "agents"), `${name}.md`);
  const filePath = existing?.source === selectedSource && existing.filePath ? existing.filePath : defaultPath;
  let fileExists = false;
  try { await access(filePath); fileExists = true; } catch { /* new file */ }
  if (existing || fileExists) {
    const action = existing?.source === selectedSource ? "Replace" : "Override";
    if (!(await ctx.ui.confirm(`${action} agent?`, `An agent named “${existing?.name ?? name}” already exists. Write the generated ${selectedSource} definition?`))) return false;
  }
  const preview = `Harness: ${kind}\nExecution: ${execution}\nModel: ${model ?? "default"}\nThinking: ${thinking}\nTools: ${generated.tools.join(", ") || "none"}\n\nTest prompt:\n${generated.testPrompt}`;
  if (!(await ctx.ui.confirm("Create and test agent?", preview))) return false;

  await writeDefinitionFile(filePath, {
    frontmatter: {
      name: generated.name,
      display_name: generated.displayName,
      description: generated.description,
      category: generated.category,
      tools: generated.tools.join(", "),
      thinking,
      kind,
      execution,
      model,
      use_cases: generated.useCases,
      dispatch_guidance: generated.dispatchGuidance,
      test_prompt: generated.testPrompt,
      enabled: true,
    },
    body: generated.prompt,
  });
  await manager.reload();
  // registerTool is the supported runtime refresh path. Do not rely on the
  // runtime retaining a mutable reference to the original definition object.
  refreshAgentTool();
  ctx.ui.notify(`Created ${selectedSource} agent “${name}” at ${filePath}.`, "info");

  await verifyAgent(ctx, manager, name, generated.testPrompt);
  return manager.settingsForUI().joinMode === "smart" ? startRoutingTest(name, generated.testPrompt, ctx) : false;
}

export default async function (pi: ExtensionAPI): Promise<void> {
  let manager: SubagentManager | undefined;
  let unsubscribeFooter: (() => void) | undefined;
  let pendingRoutingTest: { name: string; prompt: string; runStarted: boolean; timer: ReturnType<typeof setTimeout> } | undefined;
  pi.registerMessageRenderer("subagents", (message, { expanded }, theme) => {
    const details = message.details as { type?: string; kind?: string; runs?: unknown[] } | undefined;
    if (details?.type !== "subagent-notification" || !Array.isArray(details.runs)) return undefined;
    return new SubagentNotificationComponent(details as any, expanded, theme);
  });
  const refreshAgentTool = (): void => {
    const registration: ToolDefinition<typeof agentSchema> = {
      name: "Agent", label: "Agent", description: buildAgentToolDescription(manager?.definitionsForUI() ?? []), promptSnippet: AGENT_TOOL_PROMPT_SNIPPET, promptGuidelines: AGENT_TOOL_PROMPT_GUIDELINES, parameters: agentSchema,
      async execute(_id, params, _signal, onUpdate) {
        const active = requireManager(manager);
        try {
          const result = await active.launch(params as unknown as AgentRequest, (partial, snapshot) => onUpdate?.({
            content: [{ type: "text", text: partial }],
            details: { ...snapshot, output: partial, partialOutput: partial, status: "running" },
          }), _signal);
          if (result.status === "failed" || result.status === "aborted") throw new Error(failedRunMessage(result));
          return { content: [{ type: "text", text: result.status === "queued" || result.status === "running" ? `Queued ${result.agent} as ${result.id}. Continue useful parent work; smart join may deliver it automatically. Use get_subagent_result only when this result is needed.` : outputText(result) }], details: result };
        } catch (error) { throw new Error(asError(error), { cause: error }); }
      },
      renderCall(args, theme) { return new Text(`${theme.fg("toolTitle", "Agent")} ${theme.fg("accent", args.subagent_type)} ${theme.fg("dim", args.description)}`, 0, 0); },
      renderResult(result, options, theme, context) { return renderRunResult(result, options, theme, context); },
    };
    // Register a fresh definition so the active parent prompt receives the
    // current discovered-agent metadata; mutating a prior object is not enough.
    pi.registerTool(registration);
  };

  const clearRoutingTest = (): void => {
    if (pendingRoutingTest) clearTimeout(pendingRoutingTest.timer);
    pendingRoutingTest = undefined;
  };
  const startRoutingTest = (name: string, prompt: string, ctx: ExtensionContext): boolean => {
    if (pendingRoutingTest) {
      ctx.ui.notify(`Skipped autocall validation for “${name}”: another validation is already pending.`, "warning");
      return false;
    }
    const timer = setTimeout(() => {
      if (pendingRoutingTest?.name.toLocaleLowerCase() !== name.toLocaleLowerCase()) return;
      clearRoutingTest();
      ctx.ui.notify(`Autocall validation for “${name}” timed out before the parent settled.`, "warning");
    }, 120_000);
    pendingRoutingTest = { name, prompt, runStarted: false, timer };
    ctx.ui.notify(`Testing whether the parent routes the generated task to “${name}”…`, "info");
    if (ctx.isIdle()) pi.sendUserMessage(prompt);
    else pi.sendUserMessage(prompt, { deliverAs: "followUp" });
    return true;
  };

  pi.on("message_start", (event) => {
    const pending = pendingRoutingTest;
    if (!pending || event.message.role !== "user") return;
    const content = event.message.content;
    const text = typeof content === "string" ? content : content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
    if (text === pending.prompt) pending.runStarted = true;
  });
  pi.on("tool_call", (event, ctx) => {
    const pending = pendingRoutingTest;
    if (!pending || !pending.runStarted || event.toolName !== "Agent") return;
    const subagentType = typeof event.input.subagent_type === "string" ? event.input.subagent_type : "";
    if (subagentType.toLocaleLowerCase() !== pending.name.toLocaleLowerCase()) return;
    clearRoutingTest();
    ctx.ui.notify(`Autocall validation succeeded: the parent called Agent with “${pending.name}”.`, "info");
  });
  pi.on("agent_settled", (_event, ctx) => {
    const pending = pendingRoutingTest;
    if (!pending?.runStarted) return;
    clearRoutingTest();
    ctx.ui.notify(`Autocall validation: the parent settled without calling Agent with “${pending.name}”.`, "warning");
  });
  pi.on("session_start", async (_event, ctx) => {
    clearRoutingTest(); unsubscribeFooter?.();
    if (manager) await manager.cleanup();
    manager = new SubagentManager(pi, ctx); await manager.start(); refreshAgentTool();
    const refreshFooter = () => {
      const text = manager ? runFooterStatus(manager.list()) : undefined;
      ctx.ui.setStatus("pi-herdr-subagents", text ? ctx.ui.theme.fg("accent", text) : undefined);
    };
    unsubscribeFooter = manager.onRunsChanged(refreshFooter);
    refreshFooter();
  });
  pi.on("session_shutdown", async (_event, ctx) => { clearRoutingTest(); unsubscribeFooter?.(); unsubscribeFooter = undefined; ctx.ui.setStatus("pi-herdr-subagents", undefined); ctx.ui.setStatus("herdr-subagents", undefined); if (manager) await manager.cleanup(); manager = undefined; });

  refreshAgentTool();
  pi.registerTool({
    name: "get_subagent_result", label: "Get subagent result", description: "Wait for a session-local subagent run without polling and return its partial or final output.", parameters: resultSchema,
    async execute(_id, params) {
      try { const result = await requireManager(manager).result(params.agent_id, params.wait !== false, params.verbose === true); if (result.status === "failed" || result.status === "aborted") throw new Error(failedRunMessage(result)); return { content: [{ type: "text", text: outputText(result, params.verbose === true) }], details: result }; }
      catch (error) { throw new Error(asError(error), { cause: error }); }
    },
    renderCall(args, theme) { return new Text(`${theme.fg("toolTitle", "get_subagent_result")} ${theme.fg("accent", args.agent_id)}`, 0, 0); },
    renderResult(result, options, theme, context) { return renderRunResult(result, options, theme, context); },
  });
  pi.registerTool({
    name: "steer_subagent", label: "Steer subagent", description: "Add an instruction to a queued or running session-local subagent.", parameters: steerSchema,
    async execute(_id, params) {
      try { const result = await requireManager(manager).steer(params.agent_id, params.message); return { content: [{ type: "text", text: `Steering sent to ${result.id}.` }], details: result }; }
      catch (error) { throw new Error(asError(error), { cause: error }); }
    },
    renderCall(args, theme) { return new Text(`${theme.fg("toolTitle", "steer_subagent")} ${theme.fg("accent", args.agent_id)} ${theme.fg("dim", args.message.slice(0, 80))}`, 0, 0); },
    renderResult(result, options, theme, context) { return renderRunResult(result, options, theme, context); },
  });

  interface MenuItem { value: string; label: string; description: string; }
  interface MenuSection { heading: string; items: MenuItem[]; }

  async function mainMenu(ctx: ExtensionContext): Promise<string | undefined> {
    const sections: MenuSection[] = [
      {
        heading: "Monitor",
        items: [{ value: "runs", label: "Active & recent runs", description: "View, focus, steer, and stop running subagents" }],
      },
      {
        heading: "Agents",
        items: [
          { value: "agents", label: "Browse definitions", description: "Inspect, configure models, and view agent definitions" },
          { value: "create", label: "Create new agent", description: "Generate, configure, and test a Pi or Claude agent" },
        ],
      },
      {
        heading: "Configuration",
        items: [
          { value: "settings", label: "Settings", description: "Concurrency, join mode, timeouts, and model overrides" },
          { value: "trust", label: "Project trust", description: "Approve or revoke project-level agent definitions" },
          { value: "reload", label: "Reload definitions", description: "Reload agent definitions from disk" },
        ],
      },
    ];

    const allItems: MenuItem[] = sections.flatMap((s) => s.items);
    const SEPARATOR_LABEL = "─".repeat(24);

    return ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
      let selectedIdx = 0;
      let cachedWidth = 0;
      let cachedLines: string[] = [];

      const HEADING_INDENT = "  ";
      const ITEM_INDENT = "    ";
      const CLOSE_INDENT = "  ";
      const PREFIX_GAP = " ";

      function selectedPrefix(): string { return theme.fg("accent", "●"); }
      function unselectedPrefix(): string { return theme.fg("dim", "○"); }
      function headingStyle(text: string): string { return theme.fg("accent", theme.bold(text)); }
      function itemStyle(text: string, selected: boolean): string { return selected ? theme.fg("accent", text) : theme.fg("text", text); }
      function descStyle(text: string): string { return theme.fg("muted", text); }
      function separatorStyle(text: string): string { return theme.fg("dim", text); }

      function getChoiceValue(index: number): string | undefined {
        if (index < allItems.length) return allItems[index].value;
        return "close";
      }

      function renderAll(width: number): string[] {
        const lines: string[] = [];
        let itemIdx = 0;

        for (const section of sections) {
          lines.push(truncateToWidth(HEADING_INDENT + headingStyle(section.heading.toUpperCase()), width));
          for (const item of section.items) {
            const selected = itemIdx === selectedIdx;
            const prefix = selected ? selectedPrefix() : unselectedPrefix();
            const styled = itemStyle(item.label, selected);
            lines.push(truncateToWidth(ITEM_INDENT + prefix + PREFIX_GAP + styled, width));
            if (selected) {
              lines.push(truncateToWidth(ITEM_INDENT + "   " + descStyle(item.description), width));
            }
            itemIdx++;
          }
          lines.push("");
        }

        lines.push(truncateToWidth(separatorStyle(SEPARATOR_LABEL), width));
        const closeSelected = selectedIdx === allItems.length;
        const closePrefix = closeSelected ? selectedPrefix() : unselectedPrefix();
        const closeStyled = closeSelected ? theme.fg("accent", "Close") : theme.fg("text", "Close");
        lines.push(truncateToWidth(CLOSE_INDENT + closePrefix + PREFIX_GAP + closeStyled, width));
        if (closeSelected) {
          lines.push(truncateToWidth(CLOSE_INDENT + "   " + descStyle("Exit the subagents menu"), width));
        }

        lines.push("");
        lines.push(truncateToWidth(theme.fg("dim", "↑↓ navigate  ·  enter select  ·  esc back"), width));

        return lines;
      }

      return {
        render(width: number): string[] {
          if (cachedWidth === width && cachedLines.length > 0) return cachedLines;
          cachedLines = renderAll(width);
          cachedWidth = width;
          return cachedLines;
        },
        invalidate(): void {
          cachedWidth = 0;
          cachedLines = [];
        },
        handleInput(data: string): void {
          const total = allItems.length + 1; // items + close

          if (matchesKey(data, Key.up)) {
            selectedIdx = (selectedIdx - 1 + total) % total;
            cachedWidth = 0;
            cachedLines = [];
            tui.requestRender();
          } else if (matchesKey(data, Key.down)) {
            selectedIdx = (selectedIdx + 1) % total;
            cachedWidth = 0;
            cachedLines = [];
            tui.requestRender();
          } else if (matchesKey(data, Key.enter)) {
            const value = getChoiceValue(selectedIdx);
            if (value !== undefined) done(value);
          } else if (matchesKey(data, Key.escape)) {
            done(undefined);
          }
        },
      };
    });
  }

  pi.registerShortcut(Key.ctrlShift("a"), {
    description: "Quick-manage active subagents",
    handler: async (ctx) => {
      const active = manager; if (!active) return;
      const live = active.list().filter((run) => run.status === "queued" || run.status === "running" || run.status === "blocked");
      const id = await ctx.ui.select("Active subagents", [...live.map((run) => `${run.id} · ${run.agent} · ${run.status} · ${run.execution ?? "pane"}`), "Back"]);
      if (!id || id === "Back") return;
      const runId = id.split(" · ")[0];
      const run = live.find((candidate) => candidate.id === runId); if (!run) return;
      const actions = run.execution === "pane" ? ["Focus", "Read", "Steer", "Stop", "Back"] : ["Stop", "Back"];
      const action = await ctx.ui.select(`${run.agent}: ${run.status}`, actions);
      if (action === "Focus") await active.focus(run.id);
      if (action === "Read") ctx.ui.notify((await active.readLive(run.id)).slice(0, 4000), "info");
      if (action === "Steer") { const text = await ctx.ui.input("Steer instruction"); if (text) await active.steer(run.id, text); }
      if (action === "Stop") await active.stop(run.id);
    },
  });

  pi.registerCommand("agents", { description: "Inspect and configure Pi-Herdr-Subagents", handler: async (_args, ctx) => {
    const active = manager; if (!active) return;
    try {
      if (!active.herdrAvailable()) ctx.ui.notify(`Herdr unavailable: ${active.herdrUnavailableMessage()}`, "warning");
      while (true) {
        const choice = await mainMenu(ctx);
        if (!choice || choice === "close") return;
        if (choice === "reload") { await active.reload(); refreshAgentTool(); ctx.ui.notify("Agent definitions reloaded without interrupting runs.", "info"); continue; }
        if (choice === "create") { if (await createAgent(ctx, active, refreshAgentTool, startRoutingTest)) return; continue; }
        if (choice === "trust") { const action = await ctx.ui.select("Project agents", ["Approve / re-approve", "Revoke", "Back"]); if (action === "Approve / re-approve") { const approved = await active.approveProject(true); refreshAgentTool(); ctx.ui.notify(approved ? "Project agents approved for this session." : "Project agents not approved.", approved ? "info" : "warning"); } else if (action === "Revoke") { active.revokeProject(); refreshAgentTool(); ctx.ui.notify("Project agents revoked for this session. Choose Approve again if needed.", "info"); } continue; }
        if (choice === "settings") {
          const settings = active.settingsForUI();
          const options = [`maxConcurrent: ${settings.maxConcurrent} background runs`, `maxHistory: ${settings.maxHistory} runs`, `joinMode: ${settings.joinMode}`, `groupTimeoutMs: ${settings.groupTimeoutMs} (${formatDuration(Number(settings.groupTimeoutMs))})`, `allowCallerModelOverride: ${settings.allowCallerModelOverride}`, `runTimeoutMs: ${settings.runTimeoutMs} (${formatDuration(Number(settings.runTimeoutMs))})`, "Back"];
          const setting = await ctx.ui.select("Settings", options); if (!setting || setting === "Back") continue;
          const match = setting.match(/^(\w+):/); if (!match) continue; const name = match[1];
          let parsed: unknown;
          if (name === "allowCallerModelOverride") { const selected = await ctx.ui.select("Allow caller model override?", ["true", "false"]); if (!selected) continue; parsed = selected === "true"; }
          else { const value = await ctx.ui.input(`New ${name}`, name.endsWith("Ms") ? `${String(settings[name])} milliseconds (0 disables)` : String(settings[name])); if (value === undefined) continue; parsed = name === "joinMode" ? value : Number(value); if (name === "joinMode" && parsed !== "async" && parsed !== "smart") { ctx.ui.notify("joinMode must be async or smart.", "error"); continue; } if (name === "maxConcurrent" && (!Number.isInteger(parsed) || (parsed as number) < 1 || (parsed as number) > 32)) { ctx.ui.notify("maxConcurrent must be an integer between 1 and 32.", "error"); continue; } if (name === "maxHistory" && (!Number.isInteger(parsed) || (parsed as number) < 1 || (parsed as number) > 1000)) { ctx.ui.notify("maxHistory must be an integer between 1 and 1000.", "error"); continue; } if ((name === "groupTimeoutMs" || name === "runTimeoutMs") && (!Number.isInteger(parsed) || (parsed as number) < 0)) { ctx.ui.notify("Enter a valid non-negative integer in milliseconds.", "error"); continue; } }
          const scope = await ctx.ui.select("Persist setting", ["session", "project", "global", "Back"]); if (!scope || scope === "Back") continue;
          await active.saveSetting(name, parsed, scope as "global" | "project" | "session"); ctx.ui.notify(scope === "session" ? "Saved for this parent session." : "Saved for future runs.", "info"); continue;
        }
        if (choice === "runs") {
          const runs = active.list();
          const selected = await selectDetailed(ctx, "Active and recent runs", runs.map((run) => ({
            value: run.id,
            label: `${statusIcon(run.status)} ${run.agent} — ${run.status}`,
            details: [
              [{ text: run.description, role: "text" }],
              [{ text: "Status: ", role: "muted" }, { text: `${statusIcon(run.status)} ${run.status}`, role: statusColorRole(run.status) }],
              [{ text: "ID: ", role: "muted" }, { text: run.id, role: "dim" }],
              [{ text: "Model: ", role: "muted" }, { text: `${run.model} (${run.modelSource})`, role: "dim" }],
              [{ text: "Harness: ", role: "muted" }, { text: `${run.kind ?? "pi"}  •  ${run.execution ?? "pane"}`, role: "dim" }],
              [{ text: "Thinking: ", role: "muted" }, { text: `${run.thinking}  •  Prompts: ${run.prompts}`, role: "dim" }],
              ...(run.worktree ? [[{ text: "Worktree: ", role: "muted" }, { text: `${run.worktree.state}  •  ${run.worktree.path || "creating"}`, role: "dim" }]] : []),
            ] as ThemedLine[],
          })));
          const run = runs.find((candidate) => candidate.id === selected); if (!run) continue;
          const live = run.status === "queued" || run.status === "running" || run.status === "blocked";
          const actions = live ? (run.execution === "pane" ? ["Focus", "Read", "Steer", "Stop", "Back"] : ["Stop", "Back"]) : ["View result", "Resume", ...(run.worktree && run.worktree.state !== "removed" ? ["Cleanup checkout"] : []), "Remove", "Back"];
          const action = await ctx.ui.select(`${run.agent}: ${run.status}`, actions);
          if (action === "View result") ctx.ui.notify(outputText(run, true).slice(0, 4000), "info");
          if (action === "Focus") await active.focus(run.id);
          if (action === "Read") ctx.ui.notify((await active.readLive(run.id)).slice(0, 4000), "info");
          if (action === "Steer") { const text = await ctx.ui.input("Steer instruction"); if (text) await active.steer(run.id, text); }
          if (action === "Stop") await active.stop(run.id);
          if (action === "Resume") { const prompt = await ctx.ui.input("Resume prompt", "Continue the task"); if (prompt) await active.resume(run.id, prompt); }
          if (action === "Cleanup checkout") { await active.cleanupWorktree(run.id); ctx.ui.notify("Safely removed the clean checkout; the branch was retained.", "info"); }
          if (action === "Remove") active.remove(run.id);
          continue;
        }
        if (choice === "agents") {
          const defs = active.definitionsForUI();
          const selected = await selectDetailed(ctx, "Agents", defs.map((def) => ({
            value: def.name,
            label: `${def.enabled ? "●" : "○"} ${def.displayName}`,
            details: ([
              [{ text: def.description, role: "text" }],
              ...(def.category ? [[{ text: "Category: ", role: "muted" }, { text: def.category, role: "dim" }]] : []),
              [{ text: "Source: ", role: "muted" }, { text: `${def.source}  •  `, role: "dim" }, { text: def.enabled ? "● enabled" : "○ disabled", role: def.enabled ? "success" : "muted" }],
              [{ text: "Harness: ", role: "muted" }, { text: `${def.kind}  •  ${def.execution ?? "pane"}`, role: "dim" }],
              ...(def.kind === "pi" ? [
                [{ text: "Model: ", role: "muted" }, { text: def.effectiveModel ?? "inherit/default", role: "dim" }],
                [{ text: "Model source: ", role: "muted" }, { text: def.effectiveModelSource ?? "unresolved", role: "dim" }],
                [{ text: "Tools: ", role: "muted" }, { text: def.tools.join(", ") || "none", role: "dim" }],
              ] : [[{ text: "Args: ", role: "muted" }, { text: def.args?.join(" ") || "none", role: "dim" }]]),
            ] as ThemedLine[]),
          })));
          const def = defs.find((candidate) => candidate.name === selected); if (!def) continue;
          const actions = [
            ...(def.kind === "pi" ? ["Configure model"] : []),
            "View definition",
            ...(def.source === "default" ? [] : [...(def.kind === "pi" || def.kind === "claude" ? ["Edit settings"] : []), "Test agent", "Delete definition"]),
            "Back",
          ];
          const action = await ctx.ui.select(def.name, actions);
          if (action === "View definition") ctx.ui.notify(`${def.description}\nSource: ${def.source}${def.filePath ? `\n${def.filePath}` : ""}\nHarness: ${def.kind}\nExecution: ${def.execution ?? "pane"}\nModel: ${def.effectiveModel ?? def.model ?? "default"} (${def.effectiveModelSource ?? "unresolved"})\nThinking: ${def.thinking ?? "medium"}\nTools: ${def.tools.join(", ")}`, "info");
          if (action === "Edit settings") {
            const currentHarness = def.kind === "claude" ? "Claude" : "Pi";
            const harness = await ctx.ui.select("Harness", [currentHarness, currentHarness === "Pi" ? "Claude" : "Pi", "Cancel"]); if (!harness || harness === "Cancel") continue;
            const kind: HerdrKind = harness === "Claude" ? "claude" : "pi";
            const executionLabels = { pane: "Herdr pane", background: "Headless background", foreground: "Headless foreground" } as const;
            const currentExecution = executionLabels[def.execution ?? "pane"];
            const executionChoice = await ctx.ui.select("Execution", [currentExecution, ...Object.values(executionLabels).filter((item) => item !== currentExecution), "Cancel"]); if (!executionChoice || executionChoice === "Cancel") continue;
            const execution: AgentExecutionMode = executionChoice === "Herdr pane" ? "pane" : executionChoice === "Headless background" ? "background" : "foreground";
            let model: string | null = null;
            if (kind === "pi") {
              const available = ctx.modelRegistry.getAvailable();
              const modelOptions = ["Inherit/default", ...available.map((item) => `${item.provider}/${item.id}`)];
              const currentModel = def.model ?? "Inherit/default";
              const selectedModel = await ctx.ui.select("Declared model", [currentModel, ...modelOptions.filter((item) => item !== currentModel), "Cancel"]); if (!selectedModel || selectedModel === "Cancel") continue;
              model = selectedModel === "Inherit/default" ? null : selectedModel;
            } else model = (await ctx.ui.input("Claude model", def.kind === "claude" ? def.model ?? "blank uses default" : "blank uses default"))?.trim() || null;
            const currentThinking = def.thinking ?? "medium";
            const thinking = await ctx.ui.select("Thinking level", [currentThinking, ...THINKING_LEVELS.filter((level) => level !== currentThinking)]) as ThinkingLevel | undefined; if (!thinking) continue;
            const testPrompt = (await ctx.ui.input("Test prompt", def.testPrompt ?? "A safe, self-contained task that exercises this agent"))?.trim(); if (!testPrompt) continue;
            if (!(await ctx.ui.confirm("Save and test agent?", "This updates the custom definition and runs its test prompt immediately."))) continue;
            await active.updateDefinition(def.name, { kind, execution, model, thinking, testPrompt });
            refreshAgentTool();
            await verifyAgent(ctx, active, def.name, testPrompt);
            if (active.settingsForUI().joinMode === "smart" && startRoutingTest(def.name, testPrompt, ctx)) return;
          }
          if (action === "Test agent") {
            if (!def.testPrompt) ctx.ui.notify("This definition has no test_prompt. Edit it first.", "warning");
            else { await verifyAgent(ctx, active, def.name, def.testPrompt); if (active.settingsForUI().joinMode === "smart" && startRoutingTest(def.name, def.testPrompt, ctx)) return; }
          }
          if (action === "Configure model") { const available = ctx.modelRegistry.getAvailable(); const options = ["Inherit/default", ...available.map((m) => `${m.provider}/${m.id}`), "Back"]; const chosen = await ctx.ui.select(`Model for ${def.name}`, options); if (!chosen || chosen === "Back") continue; const modelScope = await ctx.ui.select("Persist model", ["session", "project", "global", "Back"]); if (!modelScope || modelScope === "Back") continue; await active.setModel(def.name, chosen === "Inherit/default" ? undefined : chosen, modelScope as "session" | "project" | "global"); ctx.ui.notify(modelScope === "session" ? "Saved for this parent session." : "Saved for future runs.", "info"); }
          if (action === "Delete definition") {
            if (await ctx.ui.confirm("Delete custom agent?", `Permanently remove the custom definition for “${def.name}”? Built-in agents cannot be deleted.`)) {
              await active.deleteDefinition(def.name);
              refreshAgentTool();
              ctx.ui.notify(`Deleted custom agent “${def.name}”.`, "info");
            }
          }
        }
      }
    } catch (error) { ctx.ui.notify(asError(error), "error"); }
  }});
}
