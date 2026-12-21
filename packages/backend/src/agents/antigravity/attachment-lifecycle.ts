import { closeBoundAntigravityRunners } from "./session-lease";
import type { AntigravityRunnerRecord } from "./session-target";

/** Owns the local references and revisions for one provider instance. */
export class AntigravityAttachmentLifecycle {
  readonly #runners = new Map<string, AntigravityRunnerRecord>();
  readonly #retiredRevisions = new Map<string, number>();
  readonly #flights = new Map<string, Promise<AntigravityRunnerRecord>>();

  constructor(readonly initialRevision: number) {}

  get(sessionId: string) {
    return this.#runners.get(sessionId);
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
    connect: (initialRevision: number) => Promise<AntigravityRunnerRecord>,
  ) {
    const initialRevision = this.inactiveRevision(sessionId, cached);
    if (cached) {
      this.#retiredRevisions.set(sessionId, initialRevision - 1);
      this.#runners.delete(sessionId);
    }
    const flight = (async () => {
      if (cached?.binding?.storageScope === "shared-slot") await cached.runner.closeShared();
      else cached?.runner.close();
      return connect(initialRevision);
    })();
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
