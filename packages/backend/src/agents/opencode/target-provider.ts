import { randomUUID } from "node:crypto";
import { posix as path } from "node:path";
import { openCodePathKey, type OpenCodePathIdentity } from "./physical";

import {
  OpenCodeImportLockError,
  type OpenCodeHostCustody,
} from "../../sessions/opencode-import-lock";
import type {
  OpenCodeImportAction,
  OpenCodeImportAuthority,
} from "../../sessions/opencode-import-authority";

export type OpenCodeTargetClaim = Readonly<{
  realmId: string;
  providerEpoch: string;
  database: Readonly<{ parent: OpenCodePathIdentity; file: OpenCodePathIdentity }>;
  authority: OpenCodeImportAuthority;
  action: OpenCodeImportAction;
  operationId: string;
  planHash: string;
  bindingFingerprint: string;
}>;

export type OpenCodeTargetIds = Readonly<{
  session: string;
  messages: readonly string[];
  parts: readonly string[];
}>;

export type OpenCodeSnapshotMember = Readonly<{
  identity: OpenCodePathIdentity;
  sha256: string;
  bytes: number;
}>;

type CopyDigest = Readonly<Pick<OpenCodeSnapshotMember, "sha256" | "bytes">>;

export type OpenCodeSnapshotSource = Readonly<{
  main: OpenCodeSnapshotMember;
  wal: OpenCodeSnapshotMember | null;
  journalPresent: boolean;
  shmPresent: boolean;
}>;

export type OpenCodeSnapshotWitness = Readonly<{
  leaseId: string;
  snapshotId: string;
  claim: OpenCodeTargetClaim;
  schema: "1.18.32";
  sourceBefore: OpenCodeSnapshotSource;
  sourceAfter: OpenCodeSnapshotSource;
  copy: Readonly<{ main: CopyDigest; wal: CopyDigest | null }>;
  queried: OpenCodeTargetIds;
  occupied: readonly string[];
  noActiveOrganization: boolean;
}>;

type ClosedWriter = Readonly<{
  leaseId: string;
  operationId: string;
  planHash: string;
  state: "stopped" | "unconfirmed";
}>;

type OpenCodeStartedImport = Readonly<{ settled: Promise<ClosedWriter> }>;

export type OpenCodeImportEffectGate = (
  authority: OpenCodeImportAuthority,
  commit: () => OpenCodeStartedImport,
) => OpenCodeStartedImport;

// This is an internally configured deployment capability. An implementation must own
// the OS writer boundary across processes and obtain snapshot evidence on that boundary.
export interface OpenCodePrivilegedTargetProvider {
  // Null is an explicit refusal with no remaining acquisition to settle.
  acquireTarget(
    claim: OpenCodeTargetClaim,
    acquisitionId: string,
  ): Promise<OpenCodePrivilegedTargetLease | null>;
  // Settle the original acquisition or its attempted release. "not-held" proves no
  // owned lease or writer remains and no delayed grant can still materialize.
  reconcileTargetCustody(
    claim: OpenCodeTargetClaim,
    acquisitionId: string,
  ): Promise<
    Readonly<{
      claim: OpenCodeTargetClaim;
      acquisitionId: string;
      state: "not-held" | "unconfirmed";
    }>
  >;
}

export interface OpenCodePrivilegedTargetLease {
  readonly acquisitionId: string;
  // The provider must never reuse a lease ID for a subsequent acquisition.
  readonly leaseId: string;
  readonly claim: OpenCodeTargetClaim;
  observeFrozenSnapshot(ids: OpenCodeTargetIds): Promise<OpenCodeSnapshotWitness>;
  recheckFrozenSnapshot(snapshotId: string): OpenCodeSnapshotWitness | null;
  // The actual writer handoff must occur inside this call. A buffered IPC request is not a handoff.
  startImport(snapshotId: string): OpenCodeStartedImport;
  confirmWriterStopped(): Promise<ClosedWriter>;
  release(): Promise<void>;
}

type TargetRefusal =
  | "physical-target-unverified"
  | "configuration-unverified"
  | "preview-required"
  | "import-busy"
  | "outcome-unknown";

export class OpenCodeTargetError extends Error {
  constructor(readonly reason: TargetRefusal) {
    super(reason);
    this.name = "OpenCodeTargetError";
  }
}

const digest = /^[a-f0-9]{64}$/;
const epoch = /^[a-f0-9]{32}$/;
const numeric = /^(?:0|[1-9]\d{0,23})$/;
const token = /^[a-zA-Z0-9_-]{1,128}$/;
const operation = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const maxIds = 50_000;

function validToken(value: unknown): value is string {
  return typeof value === "string" && token.test(value);
}

function unverified(): never {
  throw new OpenCodeTargetError("physical-target-unverified");
}

function safePath(value: string): boolean {
  return (
    value.length <= 4096 &&
    !value.includes("\0") &&
    path.isAbsolute(value) &&
    path.normalize(value) === value &&
    !value.endsWith("/")
  );
}

function physicalNumber(value: unknown): value is string {
  return typeof value === "string" && numeric.test(value);
}

function validPhysical(identity: OpenCodePathIdentity, kind: "directory" | "file"): boolean {
  return (
    safePath(identity.path) &&
    identity.kind === kind &&
    physicalNumber(identity.device) &&
    physicalNumber(identity.inode) &&
    identity.inode !== "0" &&
    Number.isSafeInteger(identity.mode) &&
    identity.mode >= 0 &&
    (identity.birthtimeNs === null || physicalNumber(identity.birthtimeNs))
  );
}

function copyIdentity(identity: OpenCodePathIdentity): OpenCodePathIdentity {
  const { path, kind, device, inode, mode, birthtimeNs } = identity;
  return Object.freeze({ path, kind, device, inode, mode, birthtimeNs });
}

function copyClaim(claim: OpenCodeTargetClaim): OpenCodeTargetClaim {
  const {
    authority,
    database: { parent, file },
  } = claim;
  if (
    !validToken(claim.realmId) ||
    !validToken(claim.providerEpoch) ||
    !operation.test(claim.operationId) ||
    !digest.test(claim.planHash) ||
    !digest.test(claim.bindingFingerprint) ||
    !validToken(authority.registeredId) ||
    !epoch.test(authority.scopeEpoch) ||
    !digest.test(authority.scopeDigest) ||
    !["database", "data-root"].includes(authority.targetKind) ||
    !["import", "verify"].includes(claim.action) ||
    !validPhysical(parent, "directory") ||
    !validPhysical(file, "file") ||
    path.dirname(file.path) !== parent.path ||
    parent.device !== file.device ||
    !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(path.basename(file.path))
  ) {
    return unverified();
  }
  return Object.freeze({
    realmId: claim.realmId,
    providerEpoch: claim.providerEpoch,
    database: Object.freeze({
      parent: copyIdentity(parent),
      file: copyIdentity(file),
    }),
    authority: Object.freeze({
      registeredId: authority.registeredId,
      targetKind: authority.targetKind,
      scopeEpoch: authority.scopeEpoch,
      scopeDigest: authority.scopeDigest,
    }),
    action: claim.action,
    operationId: claim.operationId,
    planHash: claim.planHash,
    bindingFingerprint: claim.bindingFingerprint,
  });
}

function claimKey(claim: OpenCodeTargetClaim): string {
  return JSON.stringify([
    claim.realmId,
    claim.providerEpoch,
    openCodePathKey(claim.database.parent),
    openCodePathKey(claim.database.file),
    claim.authority.registeredId,
    claim.authority.targetKind,
    claim.authority.scopeEpoch,
    claim.authority.scopeDigest,
    claim.action,
    claim.operationId,
    claim.planHash,
    claim.bindingFingerprint,
  ]);
}

function physicalCustodyKeys(claim: OpenCodeTargetClaim): string[] {
  const { parent, file } = claim.database;
  // The accepted name alphabet has one spelling on the supported case-insensitive volumes.
  // Excluding timestamps and path aliases from the inode key also serializes uncertain reuse.
  return [
    JSON.stringify(["name", parent.device, parent.inode, path.basename(file.path)]),
    JSON.stringify(["file", file.device, file.inode]),
  ];
}

function checkedIds(claim: OpenCodeTargetClaim, ids: OpenCodeTargetIds): OpenCodeTargetIds {
  const op = claim.operationId.replaceAll("-", "");
  const validList = (list: readonly string[], pattern: RegExp) =>
    Array.isArray(list) &&
    list.length <= maxIds &&
    Array.from(list).every((value) => typeof value === "string" && pattern.test(value)) &&
    new Set(list).size === list.length;
  if (
    ids.session !== "ses_" + op ||
    !validList(ids.messages, new RegExp(`^msg_${op}_[a-f0-9]{8}$`)) ||
    !validList(ids.parts, new RegExp(`^prt_${op}_[a-f0-9]{8}_[a-f0-9]{8}$`))
  ) {
    return unverified();
  }
  return Object.freeze({
    session: ids.session,
    messages: Object.freeze([...ids.messages]),
    parts: Object.freeze([...ids.parts]),
  });
}

function sameContent(left: CopyDigest, right: CopyDigest): boolean {
  return (
    Number.isSafeInteger(left.bytes) &&
    left.bytes >= 0 &&
    Number.isSafeInteger(right.bytes) &&
    left.bytes === right.bytes &&
    digest.test(left.sha256) &&
    left.sha256 === right.sha256
  );
}

function stampKey(stamp: OpenCodeSnapshotMember): string {
  return JSON.stringify([openCodePathKey(stamp.identity), stamp.bytes, stamp.sha256]);
}

function verifySnapshot(
  claim: OpenCodeTargetClaim,
  leaseId: string,
  ids: OpenCodeTargetIds,
  witness: OpenCodeSnapshotWitness,
): string {
  const { sourceBefore: before, sourceAfter: after, copy } = witness;
  if (
    witness.leaseId !== leaseId ||
    !validToken(witness.snapshotId) ||
    claimKey(witness.claim) !== claimKey(claim) ||
    witness.schema !== "1.18.32" ||
    before.journalPresent !== false ||
    after.journalPresent !== false ||
    typeof before.shmPresent !== "boolean" ||
    before.shmPresent !== after.shmPresent ||
    openCodePathKey(before.main.identity) !== openCodePathKey(claim.database.file) ||
    stampKey(before.main) !== stampKey(after.main) ||
    !sameContent(before.main, copy.main) ||
    before.main.bytes < 512
  ) {
    return unverified();
  }
  if (before.wal === null) {
    if (after.wal !== null || copy.wal !== null || before.shmPresent) return unverified();
  } else {
    if (
      !validPhysical(before.wal.identity, "file") ||
      before.wal.identity.path !== claim.database.file.path + "-wal" ||
      before.wal.identity.device !== claim.database.parent.device ||
      before.wal.identity.inode === claim.database.file.inode ||
      !after.wal ||
      !copy.wal ||
      stampKey(before.wal) !== stampKey(after.wal) ||
      !sameContent(before.wal, copy.wal)
    ) {
      return unverified();
    }
  }
  const queried = checkedIds(claim, witness.queried);
  if (
    JSON.stringify(queried) !== JSON.stringify(ids) ||
    !Array.isArray(witness.occupied) ||
    witness.occupied.length !== 0
  ) {
    return unverified();
  }
  if (witness.noActiveOrganization !== true) {
    throw new OpenCodeTargetError("configuration-unverified");
  }
  return JSON.stringify([
    witness.snapshotId,
    stampKey(before.main),
    before.wal && stampKey(before.wal),
    before.shmPresent,
  ]);
}

type TargetPhase =
  | "held"
  | "observing"
  | "ready"
  | "running"
  | "unknown"
  | "settled"
  | "releasing"
  | "release-unconfirmed"
  | "local-cleanup"
  | "released";

type PendingAcquisition = {
  claim: OpenCodeTargetClaim;
  release: () => void;
  reconcile?: () => Promise<boolean>;
  checking: boolean;
};

export class OpenCodeTargetProvider {
  #operations = new Map<string, "held" | PendingAcquisition>();

  constructor(
    private readonly acquireCustody: OpenCodeHostCustody,
    private readonly provider?: OpenCodePrivilegedTargetProvider,
  ) {}

  async acquireTarget(claim: OpenCodeTargetClaim): Promise<OpenCodeTargetLease> {
    const provider = this.provider;
    if (!provider) return unverified();
    let current: OpenCodeTargetClaim;
    try {
      current = copyClaim(claim);
    } catch {
      return unverified();
    }
    if (this.#operations.has(current.operationId)) throw new OpenCodeTargetError("import-busy");
    const acquisitionId = randomUUID();
    let release: () => void;
    try {
      release = this.acquireCustody(current.operationId, physicalCustodyKeys(current));
    } catch (error) {
      if (error instanceof OpenCodeImportLockError) {
        if (error.finishCleanup) return this.#remember(current, error.finishCleanup);
        if (error.reason === "import-busy") throw new OpenCodeTargetError(error.reason);
      }
      return unverified();
    }
    this.#operations.set(current.operationId, "held");
    const finish = () => {
      release();
      this.#operations.delete(current.operationId);
    };
    const reconcile = async () => {
      const result = await provider.reconcileTargetCustody(current, acquisitionId);
      return (
        result.state === "not-held" &&
        result.acquisitionId === acquisitionId &&
        claimKey(result.claim) === claimKey(current)
      );
    };
    let lease: OpenCodePrivilegedTargetLease | null;
    let leaseId: string | undefined;
    try {
      lease = await provider.acquireTarget(current, acquisitionId);
      if (lease !== null) {
        leaseId = lease.leaseId;
        if (
          lease.acquisitionId !== acquisitionId ||
          !validToken(leaseId) ||
          claimKey(lease.claim) !== claimKey(current)
        ) {
          throw new OpenCodeTargetError("outcome-unknown");
        }
      }
    } catch {
      // A malformed reply cannot release an unrelated privileged lease.
      return this.#remember(current, release, reconcile);
    }
    if (lease === null || leaseId === undefined) {
      try {
        finish();
      } catch {
        return this.#remember(current, release);
      }
      return unverified();
    }
    return new TargetLease(current, leaseId, lease, finish, reconcile);
  }

  #remember(
    claim: OpenCodeTargetClaim,
    release: () => void,
    reconcile?: () => Promise<boolean>,
  ): never {
    this.#operations.set(claim.operationId, { claim, release, reconcile, checking: false });
    throw new OpenCodeTargetError("outcome-unknown");
  }

  /** Reconcile only the failed acquisition for this original claim, with no new dispatch. */
  async reconcileAcquisition(claim: OpenCodeTargetClaim): Promise<boolean> {
    let current: OpenCodeTargetClaim;
    try {
      current = copyClaim(claim);
    } catch {
      throw new OpenCodeTargetError("preview-required");
    }
    const pending = this.#operations.get(current.operationId);
    if (!pending || pending === "held" || claimKey(pending.claim) !== claimKey(current)) {
      throw new OpenCodeTargetError("preview-required");
    }
    if (pending.checking) throw new OpenCodeTargetError("import-busy");
    pending.checking = true;
    try {
      if (pending.reconcile) {
        if (!(await pending.reconcile())) return false;
        pending.reconcile = undefined;
      }
      pending.release();
      this.#operations.delete(current.operationId);
      return true;
    } catch {
      return false;
    } finally {
      pending.checking = false;
    }
  }
}

export interface OpenCodeTargetLease {
  observeFrozenSnapshot(ids: OpenCodeTargetIds): Promise<void>;
  runOnce(gate: OpenCodeImportEffectGate): Promise<"stopped" | "unconfirmed">;
  confirmStopped(): Promise<boolean>;
  // The owner calls this only after completing the disposition of the original operation's records.
  release(): Promise<void>;
}

class TargetLease implements OpenCodeTargetLease {
  #phase: TargetPhase = "held";
  #snapshot?: { id: string; key: string; ids: OpenCodeTargetIds };
  constructor(
    private readonly claim: OpenCodeTargetClaim,
    private readonly leaseId: string,
    private readonly lease: OpenCodePrivilegedTargetLease,
    private readonly releaseCustody: () => void,
    private readonly reconcileCustody: () => Promise<boolean>,
  ) {}

  async observeFrozenSnapshot(ids: OpenCodeTargetIds): Promise<void> {
    if (this.#phase !== "held") throw new OpenCodeTargetError("import-busy");
    this.#phase = "observing";
    try {
      const expected = checkedIds(this.claim, ids);
      const witness = await this.lease.observeFrozenSnapshot(expected);
      const key = verifySnapshot(this.claim, this.leaseId, expected, witness);
      this.#snapshot = { id: witness.snapshotId, key, ids: expected };
      this.#phase = "ready";
    } catch (error) {
      this.#phase = "held";
      if (error instanceof OpenCodeTargetError) throw error;
      return unverified();
    }
  }

  async runOnce(gate: OpenCodeImportEffectGate): Promise<"stopped" | "unconfirmed"> {
    const snapshot = this.#snapshot;
    if (this.claim.action !== "import" || this.#phase !== "ready" || !snapshot) {
      throw new OpenCodeTargetError("preview-required");
    }
    this.#phase = "running";
    let accepting = true;
    let consumed = false;
    let dispatched = false;
    let actual: OpenCodeStartedImport | undefined;
    let settled: Promise<ClosedWriter | null> | undefined;
    try {
      const started = gate(this.claim.authority, () => {
        if (!accepting || consumed) throw new OpenCodeTargetError("preview-required");
        consumed = true;
        try {
          const current = this.lease.recheckFrozenSnapshot(snapshot.id);
          if (
            !current ||
            verifySnapshot(this.claim, this.leaseId, snapshot.ids, current) !== snapshot.key
          ) {
            return unverified();
          }
        } catch (error) {
          if (error instanceof OpenCodeTargetError) throw error;
          return unverified();
        }
        dispatched = true;
        actual = this.lease.startImport(snapshot.id);
        settled = Promise.resolve(actual.settled).catch(() => null);
        return actual;
      });
      accepting = false;
      if (!actual) throw new OpenCodeTargetError("preview-required");
      if (started !== actual) throw new OpenCodeTargetError("outcome-unknown");
      const result = await settled;
      if (result && this.#isStopped(result)) {
        this.#phase = "settled";
        return "stopped";
      }
    } catch (error) {
      if (!dispatched) {
        this.#phase = "settled";
        if (error instanceof OpenCodeTargetError) throw error;
        throw new OpenCodeTargetError("preview-required");
      }
      // A dispatch threw, lost its response or returned mismatched completion evidence.
      // The privileged provider must determine whether the writer has actually stopped.
    } finally {
      accepting = false;
    }
    this.#phase = "unknown";
    return "unconfirmed";
  }

  async confirmStopped(): Promise<boolean> {
    if (this.#phase !== "unknown") throw new OpenCodeTargetError("preview-required");
    this.#phase = "running";
    try {
      if (this.#isStopped(await this.lease.confirmWriterStopped())) {
        this.#phase = "settled";
        return true;
      }
    } catch {
      // Lack of evidence cannot clear custody.
    }
    this.#phase = "unknown";
    return false;
  }

  #isStopped(result: ClosedWriter): boolean {
    return (
      result.state === "stopped" &&
      result.leaseId === this.leaseId &&
      result.operationId === this.claim.operationId &&
      result.planHash === this.claim.planHash
    );
  }

  async release(): Promise<void> {
    if (this.#phase === "released") return;
    if (this.#phase === "observing" || this.#phase === "running" || this.#phase === "releasing") {
      throw new OpenCodeTargetError("import-busy");
    }
    if (this.#phase === "unknown") throw new OpenCodeTargetError("outcome-unknown");
    if (this.#phase !== "local-cleanup") {
      const needsEvidence = this.#phase === "release-unconfirmed";
      this.#phase = "releasing";
      try {
        if (needsEvidence) {
          if (!(await this.reconcileCustody())) throw new OpenCodeTargetError("outcome-unknown");
        } else {
          await this.lease.release();
        }
      } catch {
        this.#phase = "release-unconfirmed";
        throw new OpenCodeTargetError("outcome-unknown");
      }
    }
    this.#phase = "local-cleanup";
    try {
      this.releaseCustody();
    } catch {
      throw new OpenCodeTargetError("outcome-unknown");
    }
    this.#phase = "released";
  }
}
