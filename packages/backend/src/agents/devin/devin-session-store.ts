import { constants, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import JSON5 from "json5";
import { isReparseOrSymlinkAsync } from "../../native-files";
import { devinConfigHome } from "./devin-session-home";

const maxConfigBytes = 256 * 1024;

function generation(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

/** Native management and AgentKib's verification must operate on the same store. */
export async function devinUsesSqliteStore(environment: NodeJS.ProcessEnv): Promise<boolean> {
  const override = environment.DEVIN_SESSION_STORE;
  if (override !== undefined) return override === "sqlite";

  const file = path.join(devinConfigHome(environment), "config.json");
  try {
    const original = await lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (original === null) return true;
    if (
      !original.isFile() ||
      original.size > maxConfigBytes ||
      (await isReparseOrSymlinkAsync(file, original))
    )
      return false;

    const handle = await open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const opened = await handle.stat({ bigint: true });
      const expected = generation(original);
      if (!opened.isFile() || generation(opened) !== expected) return false;

      const size = Number(original.size);
      const bytes = Buffer.alloc(size + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      const current = await lstat(file, { bigint: true });
      if (!current.isFile() || bytesRead !== size || generation(current) !== expected) return false;

      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size));
      const config: unknown = JSON5.parse(text);
      if (!config || typeof config !== "object" || Array.isArray(config)) return false;
      return (
        !Object.hasOwn(config, "session_store") ||
        (config as Record<string, unknown>).session_store === "sqlite"
      );
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}
