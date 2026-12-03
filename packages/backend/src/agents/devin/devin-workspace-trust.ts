import { constants, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { isReparseOrSymlinkAsync } from "../../native-files";
import { lexicalPathIdentity } from "../../paths";
import { devinDataHome } from "./devin-sessions";

const MAX_TRUST_BYTES = 1024 * 1024;
type WorkspaceTrust = "trusted" | "untrusted" | "unverified";

function trustFile(environment: NodeJS.ProcessEnv) {
  return path.join(devinDataHome(environment), "trusted_workspaces.json");
}

function generation(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

async function trustStat(file: string): Promise<BigIntStats | null> {
  const stat = await lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (
    stat &&
    (!stat.isFile() ||
      stat.size > MAX_TRUST_BYTES ||
      (process.getuid && (stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o022n) !== 0n)) ||
      (await isReparseOrSymlinkAsync(file, stat)))
  )
    throw new Error("invalid-devin-trust-file");
  return stat;
}

async function readNativeTrust(
  file: string,
  stat: BigIntStats,
): Promise<ReadonlySet<string> | null> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat({ bigint: true });
    const expected = generation(stat);
    if (!opened.isFile() || generation(opened) !== expected) return null;
    const size = Number(stat.size);
    const bytes = Buffer.alloc(size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const current = await trustStat(file);
    if (!current || bytesRead !== size || generation(current) !== expected) return null;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)).trim();
    const prefix = /^\{\s*"trusted_paths"\s*:\s*/.exec(text);
    if (!prefix || !text.endsWith("}")) return null;
    // Parse the array by itself so a second field cannot shadow the native field.
    const paths: unknown = JSON.parse(text.slice(prefix[0].length, -1));
    if (
      !Array.isArray(paths) ||
      !paths.every(
        (item): item is string =>
          typeof item === "string" &&
          path.isAbsolute(item) &&
          !item.includes("\0") &&
          !item.split(/[\\/]/).includes(".."),
      )
    )
      return null;
    return new Set(paths.map(lexicalPathIdentity));
  } finally {
    await handle.close();
  }
}

function coveredByParent(roots: ReadonlySet<string>, workspace: string): boolean {
  for (const root of roots) {
    const relative = path.relative(root, workspace);
    if (relative && relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative)) return true;
  }
  return false;
}

/** Native trust is read only for role assignment. Devin still enforces trust on dispatch. */
export class DevinWorkspaceTrust {
  #snapshot?: { key: string; paths: Promise<ReadonlySet<string> | null> };
  #observed = new Map<string, { key: string; result: "trusted" | "untrusted" }>();

  async read(
    workspace: string,
    executable: string,
    environment: NodeJS.ProcessEnv,
  ): Promise<WorkspaceTrust> {
    const file = trustFile(environment);
    try {
      const stat = await trustStat(file);
      if (!stat) return "untrusted";
      const key = JSON.stringify([file, generation(stat)]);
      const pathKey = lexicalPathIdentity(workspace);
      const observed = this.#observed.get(JSON.stringify([pathKey, executable]));
      if (observed?.key === key) return observed.result;
      if (this.#snapshot?.key !== key)
        this.#snapshot = { key, paths: readNativeTrust(file, stat).catch(() => null) };
      const snapshot = this.#snapshot;
      const roots = await snapshot.paths;
      if (!roots) {
        if (this.#snapshot === snapshot) this.#snapshot = undefined;
        return "unverified";
      }
      if (roots.has(pathKey)) return "trusted";
      // A parent entry can have a different scope in another native build.
      return coveredByParent(roots, pathKey) ? "unverified" : "untrusted";
    } catch {
      return "unverified";
    }
  }

  async observe(workspace: string, executable: string, environment: NodeJS.ProcessEnv) {
    const file = trustFile(environment);
    const read = () => trustStat(file).catch(() => null);
    const before = await read();
    const key = JSON.stringify([lexicalPathIdentity(workspace), executable]);
    return async (success: boolean) => {
      const after = await read();
      if (!before || !after || generation(before) !== generation(after)) return;
      this.#observed.delete(key);
      if (this.#observed.size >= 128) this.#observed.delete(this.#observed.keys().next().value!);
      this.#observed.set(key, {
        key: JSON.stringify([file, generation(after)]),
        result: success ? "trusted" : "untrusted",
      });
    };
  }
}
