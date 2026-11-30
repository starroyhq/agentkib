import { promises as fs } from "node:fs";
import path from "node:path";
import { skillDirectoryScanMode } from "./asset-scan-ignored";

const MAX_SKILL_SCAN_ENTRIES = 1_024;
const MAX_SKILL_SCAN_DEPTH = 32;

type RootStatus = "read" | "missing" | "unreadable";

type SkillCandidate = {
  name: string;
  path: string;
  resolvedPath: string;
  symbolicLink: boolean;
  nested: boolean;
};

function absent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function hasSkillEntrypoint(
  directory: string,
  requireRegularFile: boolean,
): Promise<boolean> {
  try {
    const entrypoint = await fs.lstat(path.join(directory, "SKILL.md"));
    return !requireRegularFile || entrypoint.isFile();
  } catch (error) {
    if (absent(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR") return false;
    throw error;
  }
}

export async function scanSkillInventoryRoot(
  root: string,
  scanNested: boolean,
  warnings: Set<string>,
) {
  const candidates: SkillCandidate[] = [];
  let scanned = 0;
  let limitReached = false;
  const warn = (file: string, error: unknown) =>
    warnings.add(`${file}: ${(error as Error).message}`);

  async function visit(directory: string, depth: number): Promise<RootStatus> {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (depth === 0 && absent(error)) return "missing";
      warn(directory, error);
      return "unreadable";
    }
    for (const entry of entries) {
      const mode = skillDirectoryScanMode(entry.name, depth === 0);
      if (mode === "skip") continue;
      if (++scanned > MAX_SKILL_SCAN_ENTRIES) {
        limitReached = true;
        break;
      }
      const symbolicLink = entry.isSymbolicLink();
      if (!entry.isDirectory() && !symbolicLink) continue;
      const entryPath = path.join(directory, entry.name);
      try {
        const resolvedPath = await fs.realpath(entryPath);
        if (symbolicLink && !(await fs.stat(resolvedPath)).isDirectory()) continue;
        if (await hasSkillEntrypoint(resolvedPath, mode === "entrypoint"))
          candidates.push({
            name: entry.name,
            path: entryPath,
            resolvedPath,
            symbolicLink,
            nested: depth > 0,
          });
      } catch (error) {
        warn(entryPath, error);
        continue;
      }
      // Links may identify a Skill but are never followed into the directory tree.
      if (!scanNested || symbolicLink || mode !== "recurse") continue;
      if (depth >= MAX_SKILL_SCAN_DEPTH)
        warnings.add(`${entryPath}: nested Skill scan depth limit reached`);
      else await visit(entryPath, depth + 1);
      if (limitReached) break;
    }
    return "read";
  }

  const rootStatus = await visit(root, 0);
  if (limitReached) warnings.add(`${root}: Skill scan limit reached`);
  return { candidates, rootStatus };
}
