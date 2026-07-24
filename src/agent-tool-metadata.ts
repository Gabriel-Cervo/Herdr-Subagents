import { builtinAgentSummary, builtinDispatchGuidance } from "./builtins.ts";
import type { AgentDefinition } from "./types.ts";

export function buildAgentToolDescription(customDefinitions: readonly AgentDefinition[] = []): string {
  const custom = customDefinitions.filter((agent) => agent.source !== "default" && agent.enabled);
  const customSummary = custom.map((agent) => {
    const guidance = agent.dispatchGuidance ? ` ${agent.dispatchGuidance}` : "";
    const useCases = agent.useCases?.length ? ` Use cases: ${agent.useCases.join("; ")}.` : "";
    return `- ${agent.name} [${agent.kind}, ${agent.execution ?? "pane"}]: ${agent.description}${guidance}${useCases}`;
  }).join("\n");
  return [
    "Run an isolated coding agent. Definitions can use an interactive Herdr pane or headless Pi/Claude foreground/background execution without a pane. Every write-capable run uses its own Git worktree and branch. Choose a definition that matches the task; delegate substantial, beneficial work rather than trivial steps.",
    "Built-in agent definitions:",
    builtinAgentSummary(),
    custom.length ? `Discovered custom definitions:\n${customSummary}` : "Custom configured definitions may also be available; use their exact names when known.",
    "Background runs return an id and smart join may report a batch when useful. Continue the parent task instead of immediately fetching every background result; call get_subagent_result when you need a particular result or are ready to use it. Only the orchestrator merges preserved agent branches; results include a worktree handoff with merge and safe cleanup instructions.",
  ].join("\n");
}

export const AGENT_TOOL_DESCRIPTION = buildAgentToolDescription();

export const AGENT_TOOL_PROMPT_SNIPPET =
  `Delegate substantial work that is beneficial to the parent proactively to the built-in or discovered agent type that best matches the task. ${builtinDispatchGuidance()} Do not immediately consume every background result; keep working and retrieve results when they are needed for the next decision or final answer.`;

export const AGENT_TOOL_PROMPT_GUIDELINES = [
  `Use Agent proactively for substantial, beneficial work and dispatch by task. ${builtinDispatchGuidance()}.`,
  "For two or more independent, meaningful workstreams, consider separate Agent calls with run_in_background: true. Continue useful parent work while they run; do not immediately consume every background result, and use get_subagent_result only for results you need.",
  "Do not use Agent for trivial questions or work that is faster and clearer to do directly. Give each delegated agent a focused, self-contained prompt and description.",
  "Smart join notifications summarize completed background work when the group is ready; they are not a command to stop and fetch every result immediately.",
  "Write agents work only in their isolated checkout: they must not merge, rebase, or remove it, and should run tests, commit changes, and report branch/path/commit/changed files/verification. Only the orchestrator merges; the result includes the worktree handoff. Headless runs can be stopped but cannot be focused, read live, or steered after startup. If a run is blocked, failed, or aborted, preserve its run id and use get_subagent_result to recover available output.",
];
