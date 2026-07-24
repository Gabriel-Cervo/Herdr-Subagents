import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseFrontmatter, withFileMutationQueue } from "@earendil-works/pi-coding-agent";

export interface DefinitionDocument {
  frontmatter: Record<string, unknown>;
  body: string;
}

function scalar(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Agent frontmatter values must be JSON-compatible.");
  return encoded;
}

export function serializeDefinition(document: DefinitionDocument): string {
  const lines = Object.entries(document.frontmatter)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) throw new Error(`Unsafe agent frontmatter key '${key}'.`);
      return `${key}: ${scalar(value)}`;
    });
  return ["---", ...lines, "---", "", document.body.trim(), ""].join("\n");
}

/** Atomically write a regular definition directly inside its managed agents directory. */
export async function writeDefinitionFile(filePath: string, document: DefinitionDocument): Promise<void> {
  await withFileMutationQueue(filePath, async () => {
    const agentsDir = dirname(filePath);
    const configDir = dirname(agentsDir);
    const configStat = await lstat(configDir).catch(() => undefined);
    if (configStat?.isSymbolicLink() || (configStat && !configStat.isDirectory())) throw new Error("Refusing to write through a symlinked or non-directory configuration path.");
    await mkdir(agentsDir, { recursive: true });
    const rootStat = await lstat(agentsDir);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("Refusing to write through a symlinked or non-directory agents path.");
    const targetStat = await lstat(filePath).catch(() => undefined);
    if (targetStat && (!targetStat.isFile() || targetStat.isSymbolicLink())) throw new Error("Refusing to replace a non-regular or symlinked agent definition.");
    const tempPath = join(agentsDir, `.${Date.now()}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
    try {
      await writeFile(tempPath, serializeDefinition(document), { encoding: "utf8", mode: 0o600, flag: "wx" });
      await rename(tempPath, filePath);
    } finally { await rm(tempPath, { force: true }); }
  });
}

export async function readDefinitionFile(filePath: string): Promise<DefinitionDocument> {
  const stat = await lstat(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Refusing to edit a non-regular or symlinked agent definition.");
  const parsed = parseFrontmatter<Record<string, unknown>>(await readFile(filePath, "utf8"));
  return { frontmatter: { ...parsed.frontmatter }, body: parsed.body };
}
