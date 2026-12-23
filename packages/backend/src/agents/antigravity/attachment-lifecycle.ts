import { replaceAntigravityResident, type RepairCheck } from "./resident-repair";
import { closeBoundAntigravityRunners } from "./session-lease";
import type { AntigravityRunnerRecord } from "./session-target";

/** Owns the local references and revisions for one provider instance. */
export class AntigravityAttachmentLifecycle {
  readonly #runners = new Map<string, AntigravityRunnerRecord>();
  readonly #retiredRevisions = new Map<string, number>();
  readonly #flights = new Map<string, Promise<AntigravityRunnerRecord>>();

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

  startReplacement(
    sessionId: string,
    cached: AntigravityRunnerRecord | undefined,
    connect: (
      initialRevision: number,
      verifyRepair?: RepairCheck,
    ) => Promise<AntigravityRunnerRecord>,
    verifyClose: (record: AntigravityRunnerRecord) => void,
    nextDatabase?: string | null,
  ) {
    const initialRevision = this.inactiveRevision(sessionId, cached);
    const flight = replaceAntigravityResident(
      this.dataDir,
      cached,
      verifyClose,
      (verifyRepair) => {
        if (cached) this.retire(sessionId, cached);
        return connect(initialRevision, verifyRepair);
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
    this.#runners.clear();
    this.#retiredRevisions.clear();
    return closing;
  }
}
