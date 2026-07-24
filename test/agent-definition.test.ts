import { expect, test, vi } from "vitest";
import { complete } from "@earendil-works/pi-ai/compat";
import { extractLastStandaloneResult, generateAgentDefinition, parseGeneratedAgentJson, validateGeneratedAgentDefinition } from "../src/agent-definition.ts";

vi.mock("@earendil-works/pi-ai/compat", () => ({ complete: vi.fn() }));

test("extracts the last standalone marker pair instead of echoed prompt markers", () => {
  const marker = "__PI_SUBAGENT_RESULT_run__";
  const output = `Prompt echo: ${marker}\n${marker}\nearlier\n${marker}/\nprogress\n${marker}\nfinal\n${marker}/`;
  expect(extractLastStandaloneResult(output, marker)).toBe("final");
  expect(extractLastStandaloneResult(`echo ${marker} inline`, marker)).toBeUndefined();
});

test("extracts marker results with CRLF offsets", () => {
  const marker = "__PI_SUBAGENT_RESULT_crlf__";
  expect(extractLastStandaloneResult(`${marker}\r\nfirst\r\n${marker}/\r\n${marker}\r\nsecond\r\n${marker}/`, marker)).toBe("second");
});

test("parses fenced or surrounded generated JSON", () => {
  expect(parseGeneratedAgentJson("thinking...\n```json\n{\"displayName\":\"X\"}\n```\n")).toEqual({ displayName: "X" });
  expect(parseGeneratedAgentJson("done: {\"displayName\":\"X\"}")) .toEqual({ displayName: "X" });
});

test("validates generated definitions and rejects unsafe or incomplete tools", () => {
  const valid = validateGeneratedAgentDefinition({
    displayName: "Docs",
    description: "Writes focused documentation.",
    category: "docs",
    tools: ["read", "write"],
    thinking: "low",
    prompt: "Inspect the relevant documentation, make a focused change, and report verification.",
    useCases: ["Documentation updates"],
    dispatchGuidance: "Use for focused documentation work.",
    testPrompt: "Read the README and summarize its main sections.",
  }, "docs");
  expect(valid.name).toBe("docs");
  expect(() => validateGeneratedAgentDefinition({ ...valid, tools: ["sudo"] }, "docs")).toThrow(/unsupported/);
  expect(() => validateGeneratedAgentDefinition({ ...valid, useCases: [] }, "docs")).toThrow(/useCases/);
});

test("generates definitions with registry auth and cancellation signal", async () => {
  const response = {
    stopReason: "stop",
    content: [{ type: "text", text: JSON.stringify({
      displayName: "Docs",
      description: "Writes focused documentation.",
      category: "docs",
      tools: ["read"],
      thinking: "low",
      prompt: "Inspect documentation and report the result.",
      useCases: ["Documentation review"],
      dispatchGuidance: "Use for documentation review.",
      testPrompt: "Review the README structure and summarize its organization.",
    }) }],
  };
  const completeMock = vi.mocked(complete);
  completeMock.mockResolvedValueOnce(response as any);
  const signal = new AbortController().signal;
  const model = { provider: "provider", id: "model" } as any;
  const result = await generateAgentDefinition("docs", "Review documentation", model, {
    getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: true, apiKey: "key", headers: { "x-test": "1" }, env: { TEST: "1" } }),
    signal,
  });
  expect(result.name).toBe("docs");
  expect(completeMock).toHaveBeenCalledWith(model, expect.any(Object), { apiKey: "key", headers: { "x-test": "1" }, env: { TEST: "1" }, signal });
});

test("supports successful keyless or ambient model authentication", async () => {
  vi.mocked(complete).mockResolvedValueOnce({
    stopReason: "stop",
    content: [{ type: "text", text: JSON.stringify({
      displayName: "Ambient", description: "Uses ambient auth.", category: "core", tools: ["read"], thinking: "low",
      prompt: "Inspect the requested files and report findings.", useCases: ["Inspection"], dispatchGuidance: "Use for inspection.", testPrompt: "Inspect the README.",
    }) }],
  } as any);
  await expect(generateAgentDefinition("ambient", "Inspect files", { provider: "ambient", id: "model" } as any, {
    getApiKeyAndHeaders: vi.fn().mockResolvedValue({ ok: true, env: { ADC: "1" } }),
  })).resolves.toMatchObject({ name: "ambient" });
  expect(vi.mocked(complete)).toHaveBeenLastCalledWith(expect.any(Object), expect.any(Object), expect.objectContaining({ apiKey: undefined, env: { ADC: "1" } }));
});
