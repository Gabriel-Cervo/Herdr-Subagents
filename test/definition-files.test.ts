import { mkdtemp, mkdir, readFile, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { readDefinitionFile, serializeDefinition, writeDefinitionFile } from "../src/definition-files.ts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });

async function root(): Promise<string> { const value = await mkdtemp(path.join(os.tmpdir(), "definition-files-")); roots.push(value); return value; }

test("serializes and atomically round-trips editable definition metadata", async () => {
  const base = await root();
  const file = path.join(base, ".pi", "agents", "helper.md");
  await mkdir(path.join(base, ".pi"));
  await writeDefinitionFile(file, { frontmatter: { name: "helper", kind: "claude", execution: "background", thinking: "high", tools: "read, grep", unknown_future_field: { keep: true } }, body: "Do the work." });
  const parsed = await readDefinitionFile(file);
  expect(parsed.frontmatter).toMatchObject({ name: "helper", kind: "claude", execution: "background", unknown_future_field: { keep: true } });
  expect(parsed.body.trim()).toBe("Do the work.");
  expect(await readFile(file, "utf8")).toContain("execution: \"background\"");
});

test("rejects unsafe frontmatter keys and symlinked agent directories", async () => {
  expect(() => serializeDefinition({ frontmatter: { "bad:key": true }, body: "x" })).toThrow(/Unsafe/);
  const base = await root(); const target = await root();
  await mkdir(path.join(base, ".pi"));
  await symlink(target, path.join(base, ".pi", "agents"));
  await expect(writeDefinitionFile(path.join(base, ".pi", "agents", "x.md"), { frontmatter: { name: "x" }, body: "x" })).rejects.toThrow(/symlinked/);
});
