import path from "node:path";
import { Commands } from "../../commands";
import { currentWorkerAdmissionFingerprint } from "../../control-delivery-trace";
import { isOwnedAcpProcess } from "../acp/native-launch";
import { traceAntigravityAdmission, type AntigravityAdmissionCheck } from "./admission-trace";

const OBSERVATION_MS = 250;

type WriterEvidence = "clear" | "self" | "ownership-unverified" | "process-table-unverified";

/** Process presence is a conservative exclusion, never proof of a per-session lock. */
export function antigravityWriterEvidence(
  listing: string,
  owned = isOwnedAcpProcess,
  shared = false,
  recoverable?: (pid: number, executable: string) => boolean,
): WriterEvidence {
  const cli = /^(?:agy|agy_acp_server(?:\.par|\.exe)?)$/i;
  const rows = new Map<number, { parent: number; executable: string }>();
  for (const line of listing.trim().split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (!row) return "process-table-unverified";
    const pid = Number(row[1]);
    const parent = Number(row[2]);
    if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(parent) || rows.has(pid))
      return "process-table-unverified";
    rows.set(pid, { parent, executable: row[3]! });
  }

  // Walk back to a registered child through only CLI processes with the same executable.
  const trusted = new Set<number>();
  for (const [pid, { executable }] of rows) {
    const name = path.basename(executable);
    const isCli = cli.test(name);
    if (
      !isCli &&
      (/\/(?:Antigravity(?: IDE)?|Antigravity Editor)\.app\/Contents\//i.test(executable) ||
        /^(?:antigravity(?: ide| editor)?(?: helper.*)?|agy-desktop-.+)$/i.test(name))
    ) {
      if (!shared) return "ownership-unverified";
      continue;
    }
    if (!isCli) continue;
    if (!path.isAbsolute(executable)) return "ownership-unverified";
    const ancestry = new Set<number>();
    let ancestor = pid;
    while (true) {
      const processRow = rows.get(ancestor);
      if (ancestry.has(ancestor) || processRow?.executable !== executable)
        return "ownership-unverified";
      if (trusted.has(ancestor)) break;
      ancestry.add(ancestor);
      if (recoverable?.(ancestor, executable)) break;
      if (processRow.parent === process.pid) {
        if (!owned(ancestor, executable)) return "ownership-unverified";
        break;
      }
      ancestor = processRow.parent;
    }
    for (const verified of ancestry) trusted.add(verified);
  }
  return trusted.size ? "self" : "clear";
}

export function antigravityWriterPresent(
  listing: string,
  owned = isOwnedAcpProcess,
  shared = false,
  recoverable?: (pid: number, executable: string) => boolean,
): boolean | null {
  const evidence = antigravityWriterEvidence(listing, owned, shared, recoverable);
  return evidence === "process-table-unverified" ? null : evidence === "ownership-unverified";
}

export class AntigravityWriter {
  readonly #commands = new Commands();
  #sharedFollowing?: Promise<WriterEvidence>;
  #cached?: { checkedAt: number; evidence: WriterEvidence };
  #following?: Promise<WriterEvidence>;

  static supported(): boolean {
    return process.platform === "darwin";
  }

  close() {
    this.#commands.close();
  }

  refusal(fresh = false, check?: AntigravityAdmissionCheck): Promise<string | null> {
    if (!AntigravityWriter.supported()) return Promise.resolve("platform-unsupported");
    const cached = this.#cached;
    if (!fresh && this.#following) return this.#observed(this.#following, check);
    if (!fresh && cached && Date.now() - cached.checkedAt < OBSERVATION_MS)
      return this.#observed(cached.evidence, check);
    const following = this.#probe().then((evidence) => {
      if (this.#following === following) {
        this.#cached = { checkedAt: Date.now(), evidence };
        this.#following = undefined;
      }
      return evidence;
    });
    this.#following = following;
    return this.#observed(following, check);
  }

  sharedRefusal(
    recoverable?: (pid: number, executable: string) => boolean,
    check?: AntigravityAdmissionCheck,
  ): Promise<string | null> {
    if (!AntigravityWriter.supported()) return Promise.resolve("platform-unsupported");
    if (recoverable) return this.#observed(this.#probe(true, recoverable), check);
    if (!this.#sharedFollowing)
      this.#sharedFollowing = this.#probe(true).finally(() => {
        this.#sharedFollowing = undefined;
      });
    return this.#observed(this.#sharedFollowing, check);
  }

  async #observed(
    evidence: WriterEvidence | Promise<WriterEvidence>,
    check?: AntigravityAdmissionCheck,
  ) {
    const started = performance.now();
    // A background sample can finish after the request's control context has closed.
    const fingerprint = check === "post-dispatch" ? currentWorkerAdmissionFingerprint() : undefined;
    const result = await evidence;
    if (check)
      traceAntigravityAdmission({ stage: "writer-evidence", result, check }, started, fingerprint);
    if (result === "process-table-unverified") return "session-unavailable";
    return result === "ownership-unverified" ? "session-open-elsewhere" : null;
  }

  async #probe(
    shared = false,
    recoverable?: (pid: number, executable: string) => boolean,
  ): Promise<WriterEvidence> {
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
      return result.success && !result.truncated
        ? antigravityWriterEvidence(
            result.bytes.toString("utf8"),
            isOwnedAcpProcess,
            shared,
            recoverable,
          )
        : "process-table-unverified";
    } catch {
      return "process-table-unverified";
    }
  }
}
