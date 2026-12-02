import path from "node:path";
import { Commands } from "../../commands";
import { isOwnedAcpProcess } from "../acp/native-launch";

const OBSERVATION_MS = 250;

/** Process presence is a conservative exclusion, never proof of a per-session lock. */
export function antigravityWriterPresent(
  listing: string,
  owned = isOwnedAcpProcess,
): boolean | null {
  const rows = listing.trim().split("\n");
  let present = false;
  for (const line of rows) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (!row) return null;
    const command = row[3]!;
    const name = path.basename(command);
    if (/\/(?:Antigravity(?: IDE)?|Antigravity Editor)\.app\/Contents\//i.test(command))
      present = true;
    else if (/^(?:antigravity(?: ide| editor)?(?: helper.*)?|agy-desktop-.+)$/i.test(name))
      present = true;
    else if (
      /^(?:agy|agy_acp_server(?:\.par|\.exe)?)$/i.test(name) &&
      !(Number(row[2]) === process.pid && owned(Number(row[1])))
    )
      present = true;
  }
  return present;
}

export class AntigravityWriter {
  readonly #commands = new Commands();
  #cached?: { checkedAt: number; reason: string | null };
  #following?: Promise<string | null>;

  static supported(): boolean {
    return process.platform === "darwin";
  }

  get lastClear(): boolean {
    return this.#cached?.reason === null;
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

  async #probe() {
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
          ? antigravityWriterPresent(result.bytes.toString("utf8"))
          : null;
      return present === null ? "session-unavailable" : present ? "session-open-elsewhere" : null;
    } catch {
      return "session-unavailable";
    }
  }
}
