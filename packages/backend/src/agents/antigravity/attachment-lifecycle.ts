import type { AntigravitySessionHost } from "./session-host";
import { antigravityActivityWriter } from "./managed-activity";
import { replaceAntigravityResident, type ResidentRepair } from "./resident-repair";
import { closeBoundAntigravityRunners } from "./session-lease";
import type { AntigravityManagedRunner } from "./antigravity-managed-runner";
import { sameTarget, type AntigravityRunnerRecord } from "./session-target";
import { AcpUndispatchedError } from "./antigravity-acp";

/** Owns the local references and revisions for one provider instance. */
export class AntigravityAttachmentLifecycle {
  readonly #runners = new Map<string, AntigravityRunnerRecord>();
  readonly #retiredRevisions = new Map<string, number>();
  readonly #flights = new Map<string, Promise<AntigravityRunnerRecord>>();
  readonly #unpublished = new Map<
    string,
    { runner: AntigravityManagedRunner; record?: AntigravityRunnerRecord; repair: ResidentRepair }
  >();

  constructor(
    readonly initialRevision: number,
    private readonly dataDir: string,
  ) {}

  get(sessionId: string) {
    return this.#runners.get(sessionId);
  }

  ownsActivePrompt(id: string, requestId: string, launchRevision: number | undefined): boolean {
    const record = this.get(id);
    return (
      record?.runner.policyActiveTurn === requestId &&
      record.runner.connected &&
      record.runner.client.transportOpen &&
      record.runner.snapshot().stopEnabled === true &&
      record.launchRevision === launchRevision
    );
  }

  register(sessionId: string, record: AntigravityRunnerRecord) {
    this.#runners.set(sessionId, record);
    if (this.#unpublished.get(sessionId)?.runner === record.runner)
      this.#unpublished.delete(sessionId);
  }

  observeActivity(
    host: AntigravitySessionHost,
    record: AntigravityRunnerRecord,
    enabled: () => boolean,
  ) {
    const { binding, runner } = record;
    const lease = runner.sharedLease;
    if (!binding || !lease || binding.slotId !== lease.slotId) return;
    const current = () =>
      enabled() &&
      runner.connected &&
      this.get(binding.sessionId) === record &&
      host.launchRevision?.() === record.launchRevision;
    runner.observeActivity(antigravityActivityWriter(host, binding, lease, current));
  }

  stageRepair(sessionId: string, runner: AntigravityManagedRunner, repair: ResidentRepair) {
    this.#unpublished.set(sessionId, { runner, repair });
  }

  confirmRepairSettings(sessionId: string, record: AntigravityRunnerRecord) {
    const candidate = this.#unpublished.get(sessionId);
    if (candidate?.runner === record.runner) candidate.record = record;
  }

  reuseRepair(
    sessionId: string,
    target: Parameters<typeof sameTarget>[1],
    leadUrl: string | null,
    launchRevision: number | undefined,
    authorize: false | (() => void) | undefined,
    verifySource: (record: AntigravityRunnerRecord) => AntigravityRunnerRecord["idleCliVersion"],
  ) {
    const candidate = this.#liveUnpublished(sessionId);
    if (!candidate) return;
    const { record, repair } = candidate;
    if (
      !authorize ||
      !record ||
      record.runner.snapshot().status !== "idle" ||
      record.leadUrl !== leadUrl ||
      record.launchRevision !== launchRevision ||
      !sameTarget(record, target)
    )
      throw new AcpUndispatchedError("control-outcome-unconfirmed");
    authorize();
    if (
      !repair.retry(
        () => undefined,
        () => verifySource(record),
      )
    )
      throw new AcpUndispatchedError("control-outcome-unconfirmed");
    repair.assertSettled();
    record.idleCliVersion = verifySource(record);
    return record;
  }

  #liveUnpublished(sessionId: string) {
    const candidate = this.#unpublished.get(sessionId);
    if (candidate && !candidate.runner.connected) {
      // Only a dead reference may be discarded. Pending repair rows are independent.
      void candidate.runner.closeShared().catch(() => {});
      this.#unpublished.delete(sessionId);
      return;
    }
    return candidate;
  }

  entries() {
    return this.#runners.entries();
  }

  forget(sessionId: string, record: AntigravityRunnerRecord | undefined) {
    if (this.get(sessionId) === record) this.#runners.delete(sessionId);
  }

  retire(sessionId: string, record: AntigravityRunnerRecord) {
    if (this.get(sessionId) !== record) return;
    this.#retiredRevisions.set(sessionId, Number(record.runner.snapshot().revision));
    this.#runners.delete(sessionId);
  }

  inactiveRevision(sessionId: string, cached?: AntigravityRunnerRecord) {
    const last = cached?.runner.snapshot().revision ?? this.#retiredRevisions.get(sessionId);
    return Number.isSafeInteger(last) ? Number(last) + 1 : this.initialRevision;
  }

  pending(sessionId: string) {
    return this.#flights.get(sessionId);
  }

  hasUnpublishedRepair(sessionId: string) {
    return this.#unpublished.has(sessionId);
  }

  canRetryUnpublishedRepair(sessionId: string) {
    return this.#unpublished.get(sessionId)?.repair.canRetry() === true;
  }

  startReplacement(
    sessionId: string,
    cached: AntigravityRunnerRecord | undefined,
    connect: (initialRevision: number, repair?: ResidentRepair) => Promise<AntigravityRunnerRecord>,
    verifyClose: (record: AntigravityRunnerRecord) => void,
    nextDatabase?: string | null,
  ) {
    const initialRevision = this.inactiveRevision(sessionId, cached);
    const flight = replaceAntigravityResident(
      this.dataDir,
      cached,
      verifyClose,
      (repair) => {
        if (cached) this.retire(sessionId, cached);
        return connect(initialRevision, repair);
      },
      nextDatabase,
    );
    this.#flights.set(sessionId, flight);
    return flight;
  }

  finishReplacement(sessionId: string, flight: Promise<AntigravityRunnerRecord>) {
    if (this.pending(sessionId) === flight) this.#flights.delete(sessionId);
  }

  close() {
    const closing = closeBoundAntigravityRunners(this.#runners.values());
    // Shared-process shutdown releases unpublished references without a target close frame.
    this.#runners.clear();
    this.#unpublished.clear();
    this.#retiredRevisions.clear();
    return closing;
  }
}
