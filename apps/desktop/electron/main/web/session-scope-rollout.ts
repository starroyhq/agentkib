import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";

const maxConfigBytes = 1024;
const openFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** Local operator setting shared by both web services. Missing or invalid settings keep legacy reads. */
export async function scopedSessionReadsEnabled(webDataDir: string): Promise<boolean> {
  const path = join(webDataDir, "session-scope-rollout.json");
  try {
    const entry = await lstat(path);
    if (!entry.isFile() || entry.size > maxConfigBytes) return false;
    const file = await open(path, openFlags);
    try {
      // Detect replacement between lstat and open, including on platforms without O_NOFOLLOW.
      const stat = await file.stat();
      if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino) return false;
      const buffer = Buffer.alloc(maxConfigBytes + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > maxConfigBytes) return false;
      const config: unknown = JSON.parse(buffer.toString("utf8", 0, length));
      return (
        !!config && typeof config === "object" && "reads" in config && config.reads === "scoped"
      );
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}
