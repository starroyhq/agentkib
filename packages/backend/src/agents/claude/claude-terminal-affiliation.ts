import { sampleEffectClock, type EffectClock } from "../../managed/effect-permission";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import type { TerminalBridgeBinding } from "./claude-bridge-files";
import {
  ClaudeWorkspaceAffiliations,
  type ClaudeWorkspaceWitness,
} from "./claude-workspace-affiliation";

const HEARTBEAT_MS = 35_000;
type Lease = { leaseId: string; lastSeen: number; lastSeenMonotonic?: number };
type Source = {
  available(id: string): boolean;
  binding(id: string): TerminalBridgeBinding | undefined;
  lease(id: string): Lease | undefined;
  broker(): string;
  listening(): boolean;
};

export class ClaudeTerminalAffiliation {
  readonly #epochs = new ClaudeWorkspaceAffiliations();
  readonly #expired = new WeakSet<Lease>();
  #broker?: { physical: string; epoch: string };

  constructor(private readonly source: Source) {}

  #identity(sessionId: string, row = this.source.binding(sessionId)): string | null {
    return !row || row.revoked
      ? null
      : JSON.stringify([
          row.bindingId,
          this.source.lease(sessionId)?.leaseId,
          row.target.nativeId,
          row.target.workspaceId,
          lexicalPathIdentity(row.target.registeredWorkspace),
          lexicalPathIdentity(row.target.workspace),
        ]);
  }

  changed(sessionId: string) {
    this.#epochs.replacement(sessionId, this.#identity(sessionId))?.();
  }

  #leaseCurrent(sessionId: string, lease: Lease, now: number, monotonic?: number): boolean {
    if (this.source.lease(sessionId) !== lease || this.#expired.has(lease)) return false;
    if (
      now >= lease.lastSeen &&
      now - lease.lastSeen <= HEARTBEAT_MS &&
      (monotonic === undefined ||
        lease.lastSeenMonotonic === undefined ||
        (monotonic >= lease.lastSeenMonotonic &&
          monotonic - lease.lastSeenMonotonic <= HEARTBEAT_MS))
    )
      return true;
    this.#expired.add(lease);
    this.#epochs.renewLease(sessionId);
    return false;
  }

  holdsLease(sessionId: string, clock: EffectClock = sampleEffectClock()): boolean {
    const lease = this.source.lease(sessionId);
    return !!lease && this.#leaseCurrent(sessionId, lease, clock.wall, clock.monotonic);
  }

  heartbeat(sessionId: string, lease: Lease): boolean {
    if (this.source.lease(sessionId) !== lease) return false;
    const clock = sampleEffectClock();
    // Late receipts can still settle against this connection without renewing its lease.
    if (this.#leaseCurrent(sessionId, lease, clock.wall, clock.monotonic)) {
      lease.lastSeen = clock.wall;
      lease.lastSeenMonotonic = clock.monotonic;
    }
    return true;
  }

  #brokerLockIdentity(): string {
    const file = lstatSync(this.source.broker(), { bigint: true });
    if (!file.isFile()) throw new Error("invalid-Claude-broker-lease");
    return `${file.dev}:${file.ino}:${file.birthtimeNs}`;
  }

  captureBroker() {
    this.#broker = { physical: this.#brokerLockIdentity(), epoch: randomUUID() };
  }

  /** A persisted current binding can contradict a catalog row without granting a terminal lease. */
  readWorkspace = (sessionId: string): string | null | undefined => {
    if (!this.source.available(sessionId)) return;
    const row = this.source.binding(sessionId);
    if (row?.revoked && row.inflight) return;
    return row && !row.revoked ? row.target.workspaceId : null;
  };

  #verifiedBroker() {
    const broker = this.#broker;
    if (!broker) return;
    try {
      if (this.source.listening() && broker.physical === this.#brokerLockIdentity()) return broker;
    } catch {
      // A disappearing lock breaks continuity of this broker generation.
    }
    this.#broker = undefined;
  }

  /** Captures the terminal binding and the one lease eligible for this callback. */
  capture = (sessionId: string): ClaudeWorkspaceWitness | undefined => {
    if (!this.source.available(sessionId)) return;
    const row = this.source.binding(sessionId);
    const identity = this.#identity(sessionId, row);
    const epoch = this.#epochs.observe(sessionId, identity);
    if (!epoch || (row?.revoked && row.inflight)) return;
    const current = () =>
      this.source.available(sessionId) && this.#epochs.current(sessionId, epoch);
    if (!row || row.revoked) {
      return {
        fact: { kind: "absent", workspaceId: null, epoch },
        validate: () => current() && this.readWorkspace(sessionId) === null,
        liveAt: current,
      };
    }
    const lease = this.source.lease(sessionId);
    const clock = sampleEffectClock();
    if (!lease || !this.#leaseCurrent(sessionId, lease, clock.wall, clock.monotonic)) return;
    const deadline = lease.lastSeen + HEARTBEAT_MS;
    const monotonicDeadline =
      lease.lastSeenMonotonic === undefined ? Infinity : lease.lastSeenMonotonic + HEARTBEAT_MS;
    const broker = this.#verifiedBroker();
    if (!broker) return;
    const workspace = this.#registeredWorkspace(row);
    if (!workspace) {
      this.#epochs.renewLease(sessionId);
      return;
    }
    return {
      fact: {
        kind: "bound",
        workspaceId: row.target.workspaceId,
        workspace,
        epoch: `${broker.epoch}:${epoch}`,
      },
      validate: () => {
        if (
          !current() ||
          this.#identity(sessionId) !== identity ||
          this.#verifiedBroker() !== broker
        )
          return false;
        if (this.#registeredWorkspace(row) === workspace) return true;
        this.#epochs.renewLease(sessionId);
        return false;
      },
      liveAt: (now, monotonic) =>
        current() &&
        this.#leaseCurrent(sessionId, lease, now, monotonic) &&
        now <= deadline &&
        (monotonic === undefined || monotonic <= monotonicDeadline),
    };
  };

  #registeredWorkspace(row: TerminalBridgeBinding): string | undefined {
    try {
      const workspace = canonicalize(row.target.registeredWorkspace);
      const cwd = canonicalize(row.target.workspace);
      const relative = path.relative(workspace, cwd);
      if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
        return;
      return workspace;
    } catch {
      return;
    }
  }
}
