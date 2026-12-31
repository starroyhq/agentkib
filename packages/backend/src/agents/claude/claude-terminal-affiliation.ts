import { lstatSync } from "node:fs";
import path from "node:path";
import { canonicalize } from "../../paths";
import type { TerminalBridgeBinding } from "./claude-bridge-files";
import {
  ClaudeWorkspaceAffiliations,
  type ClaudeWorkspaceAffiliation,
} from "./claude-workspace-affiliation";

export const HEARTBEAT_MS = 35_000;
type Lease = { leaseId: string; lastSeen: number };
type Source = {
  available(id: string): boolean;
  binding(id: string): TerminalBridgeBinding | undefined;
  lease(id: string): Lease | undefined;
  broker(): string;
  listening(): boolean;
};

export class ClaudeTerminalAffiliation {
  readonly #epochs = new ClaudeWorkspaceAffiliations();
  #brokerIdentity?: string;

  constructor(private readonly source: Source) {}

  #identity(sessionId: string, row = this.source.binding(sessionId)): string | null {
    return !row || row.revoked
      ? null
      : JSON.stringify([
          row.bindingId,
          this.source.lease(sessionId)?.leaseId,
          row.target.workspaceId,
        ]);
  }

  changed(sessionId: string) {
    this.#epochs.replacement(sessionId, this.#identity(sessionId))?.();
  }

  heartbeat(sessionId: string, lease: Lease) {
    const now = Date.now();
    if (now - lease.lastSeen > HEARTBEAT_MS) this.#epochs.renewLease(sessionId);
    lease.lastSeen = now;
  }

  #brokerLockIdentity(): string {
    const file = lstatSync(this.source.broker(), { bigint: true });
    if (!file.isFile()) throw new Error("invalid-Claude-broker-lease");
    return `${file.dev}:${file.ino}:${file.birthtimeNs}`;
  }

  captureBroker() {
    this.#brokerIdentity = this.#brokerLockIdentity();
  }

  /** A persisted current binding can contradict a catalog row without granting a terminal lease. */
  readWorkspace = (sessionId: string): string | null | undefined => {
    if (!this.source.available(sessionId)) return;
    const row = this.source.binding(sessionId);
    if (row?.revoked && row.inflight) return;
    return row && !row.revoked ? row.target.workspaceId : null;
  };

  /** Verifies a live terminal lease or the absence of a terminal binding under the runtime owner. */
  observe = (sessionId: string): ClaudeWorkspaceAffiliation | undefined => {
    if (!this.source.available(sessionId)) return;
    const row = this.source.binding(sessionId);
    const epoch = this.#epochs.observe(sessionId, this.#identity(sessionId, row));
    if (!epoch || (row?.revoked && row.inflight)) return;
    if (!row || row.revoked) return { workspaceId: null, epoch };
    const lease = this.source.lease(sessionId);
    if (!lease || !this.source.listening() || Date.now() - lease.lastSeen > HEARTBEAT_MS) return;
    try {
      if (this.#brokerIdentity !== this.#brokerLockIdentity()) return;
      const workspace = canonicalize(row.target.registeredWorkspace);
      const cwd = canonicalize(row.target.workspace);
      const relative = path.relative(workspace, cwd);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
        return;
      return { workspaceId: row.target.workspaceId, workspace, epoch };
    } catch {
      return;
    }
  };
}
