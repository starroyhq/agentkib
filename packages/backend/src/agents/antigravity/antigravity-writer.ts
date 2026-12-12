import path from "node:path";
import { Commands } from "../../commands";
import { isOwnedAcpProcess } from "../acp/native-launch";

const OBSERVATION_MS = 250;

/** Process presence is a conservative exclusion, never proof of a per-session lock. */
export function antigravityWriterPresent(
  listing: string,
  owned = isOwnedAcpProcess,
  shared = false,
  recoverable?: (pid: number, executable: string) => boolean,
): boolean | null {
  const cli = /^(?:agy|agy_acp_server(?:\.par|\.exe)?)$/i;
  const rows = new Map<number, { parent: number; executable: string }>();
  for (const line of listing.trim().split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (!row) return null;
    const pid = Number(row[1]);
    const parent = Number(row[2]);
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(parent) || rows.has(pid)) return null;
    rows.set(pid, { parent, executable: row[3]! });
  }

  // Walk back to a registered child through only CLI processes with the same executable.
  const trusted = new Set<number>();
  for (const [pid, { executable }] of rows) {
    const name = path.basename(executable);
    if (
      /\/(?:Antigravity(?: IDE)?|Antigravity Editor)\.app\/Contents\//i.test(executable) ||
      /^(?:antigravity(?: ide| editor)?(?: helper.*)?|agy-desktop-.+)$/i.test(name)
    ) {
      if (!shared) return true;
      continue;
    }
    if (!cli.test(name)) continue;
    if (!path.isAbsolute(executable)) return true;
    const ancestry = new Set<number>();
    let ancestor = pid;
    while (true) {
      const processRow = rows.get(ancestor);
      if (ancestry.has(ancestor) || processRow?.executable !== executable) return true;
      if (trusted.has(ancestor)) break;
      ancestry.add(ancestor);
      if (recoverable?.(ancestor, executable)) break;
      if (processRow.parent === process.pid) {
        if (!owned(ancestor, executable)) return true;
        break;
      }
      ancestor = processRow.parent;
    }
    for (const verified of ancestry) trusted.add(verified);
  }
  return false;
}

export class AntigravityWriter {
  readonly #commands = new Commands();
  #sharedFollowing?: Promise<string | null>;
  #cached?: { checkedAt: number; reason: string | null };
  #following?: Promise<string | null>;

  static supported(): boolean {
    return process.platform === "darwin";
  }

  close() {
    this.#commands.close();
  }

  refusal(fresh = false): Promise<string | null> {
    if (!AntigravityWriter.supported()) return Promise.resolve("platform-unsupported");
    if (!fresh && this.#following) return this.#following;
    const cached = this.#cached;
    if (!fresh && cached && Date.now() - cached.checkedAt < OBSERVATION_MS)
      return Promise.resolve(cached.reason);
    const following = this.#probe().then((reason) => {
      if (this.#following === following) {
        this.#cached = { checkedAt: Date.now(), reason };
        this.#following = undefined;
      }
      return reason;
    });
    this.#following = following;
    return following;
  }

  sharedRefusal(
    recoverable?: (pid: number, executable: string) => boolean,
  ): Promise<string | null> {
    if (!AntigravityWriter.supported()) return Promise.resolve("platform-unsupported");
    if (recoverable) return this.#probe(true, recoverable);
    if (!this.#sharedFollowing)
      this.#sharedFollowing = this.#probe(true).finally(() => {
        this.#sharedFollowing = undefined;
      });
    return this.#sharedFollowing;
  }

  async #probe(shared = false, recoverable?: (pid: number, executable: string) => boolean) {
    try {
      const result = await this.#commands.run(
        "/bin/ps",
        ["-axww", "-o", "pid=", "-o", "ppid=", "-o", "comm="],
        {
          timeout: 1_000,
          limit: 1024 * 1024,
          allowFailure: true,
        },
      );
      const present =
        result.success && !result.truncated
          ? antigravityWriterPresent(
              result.bytes.toString("utf8"),
              isOwnedAcpProcess,
              shared,
              recoverable,
            )
          : null;
      return present === null ? "session-unavailable" : present ? "session-open-elsewhere" : null;
    } catch {
      return "session-unavailable";
    }
  }
}
