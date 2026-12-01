import { promises as fs } from "node:fs";
import path from "node:path";
import { isReparseOrSymlink } from "./native-files";
import { currentTask } from "./task-executor";

async function metadata(file: string) {
  const entry = await fs.lstat(file, { bigint: true });
  if (isReparseOrSymlink(file, entry) || (!entry.isFile() && !entry.isDirectory()))
    throw new Error("Skill observation requires regular filesystem entries");
  return {
    directory: entry.isDirectory(),
    stamp: [entry.dev, entry.ino, entry.mode, entry.size, entry.mtimeNs, entry.ctimeNs].join(":"),
  };
}

export const skillFileStamp = async (file: string): Promise<string | null> =>
  metadata(file).then(
    (entry) => entry.stamp,
    () => null,
  );

/** A shared lock-file index is reused only while the file identity remains unchanged. */
export function observeSkillIndex<T>(file: string, load: () => Promise<T>) {
  let cached: { stamp: string; value: T } | undefined;
  const stamp = () =>
    metadata(file).then(
      (entry) => entry.stamp,
      (error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? "missing" : undefined),
    );
  return async () => {
    const before = await stamp();
    if (cached && cached.stamp === before) return cached.value;
    cached = undefined;
    const value = await load();
    if (before !== undefined && before === (await stamp())) cached = { stamp: before, value };
    return value;
  };
}

/** Metadata is a skip hint only. Missing or unsafe entries always take the verified path. */
export async function skillTreeFingerprint(root: string, boundary: string): Promise<string | null> {
  const entries: [string, string][] = [];
  const walk = async (file: string, relative: string) => {
    currentTask()?.checkpoint();
    if (entries.length >= 4_096) throw new Error("Skill observation exceeds the entry limit");
    const entry = await metadata(file);
    entries.push([relative, entry.stamp]);
    if (entry.directory)
      for (const name of (await fs.readdir(file)).sort())
        await walk(path.join(file, name), relative ? `${relative}/${name}` : name);
  };
  try {
    const relative = path.relative(boundary, root);
    if (!relative || path.isAbsolute(relative) || relative.split(path.sep).includes(".."))
      return null;
    let parent = boundary;
    for (const name of relative.split(path.sep).slice(0, -1)) {
      if (!(await metadata(parent)).directory) return null;
      parent = path.join(parent, name);
    }
    if (!(await metadata(parent)).directory) return null;
    await walk(root, "");
    return JSON.stringify(entries);
  } catch {
    currentTask()?.checkpoint();
    return null;
  }
}
