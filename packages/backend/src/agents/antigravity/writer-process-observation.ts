import type { Commands } from "../../commands";

export type AntigravityWriterProcesses = ReadonlyMap<
  number,
  Readonly<{ parent: number; executable: string }>
>;

/** An incomplete process table cannot establish absence of another writer. */
export function parseAntigravityWriterProcesses(
  listing: string,
): AntigravityWriterProcesses | null {
  const processes = new Map<number, { parent: number; executable: string }>();
  for (const line of listing.trim().split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (!row) return null;
    const pid = Number(row[1]);
    const parent = Number(row[2]);
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(parent) || processes.has(pid))
      return null;
    processes.set(pid, { parent, executable: row[3]! });
  }
  return processes;
}

export async function observeAntigravityWriterProcesses(
  commands: Pick<Commands, "run">,
): Promise<AntigravityWriterProcesses | null> {
  try {
    const result = await commands.run(
      "/bin/ps",
      ["-axww", "-o", "pid=", "-o", "ppid=", "-o", "comm="],
      { timeout: 1_000, limit: 1024 * 1024, allowFailure: true },
    );
    return result.success && !result.truncated
      ? parseAntigravityWriterProcesses(result.bytes.toString("utf8"))
      : null;
  } catch {
    return null;
  }
}
