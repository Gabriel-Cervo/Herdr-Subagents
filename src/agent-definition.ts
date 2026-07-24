import { complete } from "@earendil-works/pi-ai/compat";
import type { Model } from "@earendil-works/pi-ai";
import { BUILTIN_TOOLS, THINKING_LEVELS, type BuiltinTool, type ThinkingLevel } from "./types.ts";

export interface GeneratedAgentDefinition {
  name: string;
  displayName: string;
  description: string;
  category: string;
  tools: BuiltinTool[];
  thinking: ThinkingLevel;
  prompt: string;
  useCases: string[];
  dispatchGuidance: string;
  testPrompt: string;
}

const requiredText = ["displayName", "description", "category", "prompt", "dispatchGuidance", "testPrompt"] as const;

/** Extract the final JSON object from a model response, including fenced JSON. */
export function parseGeneratedAgentJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i)?.[1];
  const candidate = fenced?.trim() || text.trim();
  try { return JSON.parse(candidate); } catch { /* find a balanced object below */ }
  const start = candidate.indexOf("{");
  if (start < 0) throw new Error("The model did not return a JSON agent definition.");
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < candidate.length; index++) {
    const char = candidate[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) {
      try { return JSON.parse(candidate.slice(start, index + 1)); }
      catch { break; }
    }
  }
  throw new Error("The model did not return a valid JSON agent definition.");
}

/** Validate and normalize the model-authored definition without granting tools. */
export function validateGeneratedAgentDefinition(value: unknown, requestedName: string): GeneratedAgentDefinition {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Generated agent definition must be a JSON object.");
  const input = value as Record<string, unknown>;
  const name = requestedName.trim();
  if (!name) throw new Error("Agent name must be non-empty.");
  for (const field of requiredText) if (typeof input[field] !== "string" || !(input[field] as string).trim()) throw new Error(`Generated agent field '${field}' must be a non-empty string.`);
  if (!Array.isArray(input.tools) || !input.tools.every((tool) => typeof tool === "string")) throw new Error("Generated agent tools must be an array of supported tool names.");
  const tools = input.tools.map((tool) => tool.trim()) as string[];
  const invalid = tools.filter((tool) => !(BUILTIN_TOOLS as readonly string[]).includes(tool));
  if (invalid.length) throw new Error(`Generated agent requested unsupported tools: ${invalid.join(", ")}.`);
  if (new Set(tools).size !== tools.length) throw new Error("Generated agent tools must not contain duplicates.");
  if (!THINKING_LEVELS.includes(input.thinking as ThinkingLevel)) throw new Error(`Generated agent thinking must be one of ${THINKING_LEVELS.join(", ")}.`);
  if (!Array.isArray(input.useCases) || input.useCases.length === 0 || !input.useCases.every((item) => typeof item === "string" && item.trim())) throw new Error("Generated agent useCases must be a non-empty array of strings.");
  return {
    name,
    displayName: (input.displayName as string).trim(),
    description: (input.description as string).trim(),
    category: (input.category as string).trim(),
    tools: tools as BuiltinTool[],
    thinking: input.thinking as ThinkingLevel,
    prompt: (input.prompt as string).trim(),
    useCases: (input.useCases as string[]).map((item) => item.trim()),
    dispatchGuidance: (input.dispatchGuidance as string).trim(),
    testPrompt: (input.testPrompt as string).trim(),
  };
}

export type AgentDefinitionAuth = {
  ok: true;
  apiKey?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
} | {
  ok: false;
  error: string;
};

export interface AgentDefinitionGenerationOptions {
  getApiKeyAndHeaders: (model: Model<any>) => Promise<AgentDefinitionAuth>;
  signal?: AbortSignal;
}

export async function generateAgentDefinition(name: string, purpose: string, model: Model<any>, options: AgentDefinitionGenerationOptions): Promise<GeneratedAgentDefinition> {
  if (!model) throw new Error("A current Pi model is required to create an agent.");
  const auth = await options.getApiKeyAndHeaders(model);
  if (!auth.ok) throw new Error(auth.error);
  const instruction = [
    "Create a Pi subagent definition for the requested purpose.",
    "Return JSON only (no Markdown fences and no explanation) with exactly these fields:",
    "displayName (human-friendly), description, category, tools (array using only read,bash,edit,write,grep,find,ls), thinking (off|minimal|low|medium|high|xhigh|max), prompt (detailed system instructions), useCases (non-empty string array), dispatchGuidance, testPrompt.",
    "Choose the least-privilege tools: read-only work must not receive bash, edit, or write; omit tools that are not needed. Make the prompt explain workflow, constraints, verification, and final reporting.",
    "testPrompt must be a safe, read-only, self-contained diagnostic task that briefly exercises the agent without editing files, running destructive commands, or requiring external credentials. It should also be natural enough for a parent model to route to this agent; do not mention Agent, subagent_type, this test, or these instructions.",
    `Agent name: ${name.trim()}`,
    `Purpose: ${purpose.trim()}`,
  ].join("\n\n");
  const response = await complete(
    model,
    { messages: [{ role: "user", content: instruction, timestamp: Date.now() }] },
    { apiKey: auth.apiKey, headers: auth.headers, env: auth.env, signal: options.signal },
  );
  if (response.stopReason === "aborted") throw new Error("Agent definition generation was cancelled.");
  const text = response.content.filter((part): part is { type: "text"; text: string } => part.type === "text").map((part) => part.text).join("\n");
  return validateGeneratedAgentDefinition(parseGeneratedAgentJson(text), name);
}

/** Find the last complete pair of standalone result marker lines. */
export function extractLastStandaloneResult(text: string, marker: string): string | undefined {
  const lines = text.split(/\r?\n/);
  let opening = -1;
  let closing = -1;
  let last: string | undefined;
  let offset = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === marker) opening = offset + line.indexOf(trimmed) + trimmed.length;
    else if (trimmed === `${marker}/` && opening >= 0) closing = offset + line.indexOf(trimmed);
    if (closing >= 0) {
      const result = text.slice(opening, closing).trim();
      // Keep looking: a model can echo an earlier answer before its final one.
      last = result;
      opening = -1;
      closing = -1;
    }
    // split() removes the separator, so account for the actual separator.
    // Adding one unconditionally shifts every later marker by one byte/character
    // for CRLF output.
    offset += line.length;
    if (text[offset] === "\r" && text[offset + 1] === "\n") offset += 2;
    else if (text[offset] === "\n") offset++;
  }
  return last;
}
