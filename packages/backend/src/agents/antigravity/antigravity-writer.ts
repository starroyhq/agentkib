import path from "node:path";
import { Commands } from "../../commands";
import { currentWorkerAdmissionFingerprint } from "../../control-delivery-trace";
import { AcpUndispatchedError } from "../acp/prompt-dispatch";
import { isOwnedAcpProcess } from "../acp/native-launch";
import { traceAntigravityAdmission, type AntigravityAdmissionCheck } from "./admission-trace";
import {
  observeAntigravityWriterProcesses,
  parseAntigravityWriterProcesses,
  type AntigravityWriterProcesses,
} from "./writer-process-observation";

const OBSERVATION_MS = 250;

type WriterEvidence = "clear" | "self" | "ownership-unverified" | "process-table-unverified";

export function antigravityWriterEvidence(
  listing: string,
  owned = isOwnedAcpProcess,
  shared = false,
  recoverable?: (pid: number, executable: string) => boolean,
): WriterEvidence {
  return judgeAntigravityWriterProcesses(
    parseAntigravityWriterProcesses(listing),
    owned,
    shared,
    recoverable,
  );
}

/** Process presence is a conservative exclusion, never proof of a per-session lock. */
function judgeAntigravityWriterProcesses(
  rows: AntigravityWriterProcesses | null,
  owned: typeof isOwnedAcpProcess,
  shared: boolean,
  recoverable?: (pid: number, executable: string) => boolean,
): WriterEvidence {
  if (!rows) return "process-table-unverified";
  const cli = /^(?:agy|agy_acp_server(?:\.par|\.exe)?)$/i;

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

/**
 * Scope is the running backend. A process-table snapshot can discover
 * a conflict but cannot prove that the external writer surrendered custody.
 */
export class AntigravitySharedWriterDomain {
  #conflict = false;

  holdConflict() {
    this.#conflict = true;
  }

  readonly assertCurrent = () => {
    if (this.#conflict) throw new AcpUndispatchedError("writer-ownership-unverified");
  };

  observe(evidence: WriterEvidence) {
    if (evidence === "ownership-unverified") this.holdConflict();
    return this.#conflict ? "writer-ownership-unverified" : null;
  }

  async sample(owned: typeof isOwnedAcpProcess) {
    this.assertCurrent();
    const commands = new Commands();
    try {
      const observed = await observeAntigravityWriterProcesses(commands);
      const evidence = judgeAntigravityWriterProcesses(
        observed?.has(process.pid) ? observed : null,
        owned,
        false,
      );
      this.observe(evidence);
      this.assertCurrent();
      if (evidence === "process-table-unverified")
        throw new AcpUndispatchedError("writer-ownership-unverified");
      return this.assertCurrent;
    } finally {
      commands.close();
    }
  }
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
    domain?: AntigravitySharedWriterDomain,
  ): Promise<string | null> {
    if (!AntigravityWriter.supported()) return Promise.resolve("platform-unsupported");
    if (recoverable) return this.#observed(this.#probe(true, recoverable), check, domain);
    if (!this.#sharedFollowing)
      this.#sharedFollowing = this.#probe(true).finally(() => {
        this.#sharedFollowing = undefined;
      });
    return this.#observed(this.#sharedFollowing, check, domain);
  }

  async #observed(
    evidence: WriterEvidence | Promise<WriterEvidence>,
    check?: AntigravityAdmissionCheck,
    domain?: AntigravitySharedWriterDomain,
  ) {
    const started = performance.now();
    // A background sample can finish after the request's control context has closed.
    const fingerprint = check === "post-dispatch" ? currentWorkerAdmissionFingerprint() : undefined;
    const result = await evidence;
    const held = domain?.observe(result);
    if (check)
      traceAntigravityAdmission({ stage: "writer-evidence", result, check }, started, fingerprint);
    // Live metadata reports its own observation. New writes still consult the shared hold.
    if (held && check !== "initial-live") return held;
    if (result === "process-table-unverified") return "session-unavailable";
    return result === "ownership-unverified" ? "session-open-elsewhere" : null;
  }

  async #probe(
    shared = false,
    recoverable?: (pid: number, executable: string) => boolean,
  ): Promise<WriterEvidence> {
    try {
      return judgeAntigravityWriterProcesses(
        await observeAntigravityWriterProcesses(this.#commands),
        isOwnedAcpProcess,
        shared,
        recoverable,
      );
    } catch {
      return "process-table-unverified";
    }
  }
}
