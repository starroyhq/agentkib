import { setTimeout as delay } from "node:timers/promises";
import { HostReadRefusal, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { SessionReaders } from "../../session-readers";
import { ReadDeliveryError } from "../../sessions/read-delivery-coordination";
import { beginReadDeliveryDirectoryRelations } from "../../sessions/read-delivery-directory-relations";
import { observeReadDeliveryExecutables } from "../../sessions/read-delivery-executable";
import {
  observeExactReadDeliveryRollout,
  observeReadDeliveryHistoryIndex,
  type ReadDeliveryHistory,
} from "../../sessions/read-delivery-history";
import {
  captureReadDeliveryHistory,
  readDeliveryObservation,
} from "../../sessions/read-delivery-observation";
import { writeReadDeliveryFacts } from "../../sessions/read-delivery-write";
import { unconfirmedCodexNativePolicy, type CodexNativePolicy } from "./codex-native-policy";
import { sameCodexHome } from "./codex-account-activity";
import type { ManagedRecord } from "./managed-records";
import { isCodexPolicyId } from "./managed-policy";
import { codexRolloutVersion, type CodexWorkspaceResumeTickets } from "./workspace-resume";

type Decision = {
  fingerprint: string;
  latest: string;
  generation: symbol;
  pending?: Promise<void>;
};

function unavailable() {
  return new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
}

export class CodexNativePolicyReader {
  readonly #decisions = new Map<string, WeakRef<Decision>>();
  readonly #collected = new FinalizationRegistry<{ id: string; reference: WeakRef<Decision> }>(
    ({ id, reference }) => {
      if (this.#decisions.get(id) === reference) this.#decisions.delete(id);
    },
  );

  constructor(
    readonly dataDir: string,
    readonly sessions: SessionReaders,
    readonly workspaceResume: CodexWorkspaceResumeTickets,
  ) {}

  read(record: ManagedRecord, inherit: boolean): CodexNativePolicy | undefined {
    if (
      (!inherit && !record.adopted) ||
      !record.native_id ||
      !sameCodexHome(record.home, () => this.sessions.codexHome())
    )
      return;

    const observe = readDeliveryObservation.getStore() !== undefined;
    let current = this.#decisions.get(record.id)?.deref();
    const track = observe || current !== undefined;
    if (observe && this.workspaceResume.attachmentPending(record.id)) throw unavailable();
    const confirmed = record.snapshot?.confirmedTurnPolicy;
    const needsVersion = Boolean(confirmed || this.workspaceResume.hasAttachment(record.id));
    const directories = needsVersion && track ? beginReadDeliveryDirectoryRelations() : undefined;
    const version = needsVersion ? this.#version(record, observe, directories) : undefined;
    let policy: CodexNativePolicy | undefined;
    let proof: ReadDeliveryHistory | undefined;
    const attached = this.workspaceResume.holds(record, version?.value);
    if (observe && this.workspaceResume.attachmentPending(record.id)) throw unavailable();
    const exact = attached
      ? "workspace-write-on-request"
      : confirmed !== null &&
          typeof confirmed === "object" &&
          "policyId" in confirmed &&
          isCodexPolicyId(confirmed.policyId) &&
          version !== undefined &&
          "version" in confirmed &&
          confirmed.version === version.value
        ? confirmed.policyId
        : undefined;
    if (version && exact) {
      policy = { policyId: exact };
      if (version.index) {
        const rollout = observeExactReadDeliveryRollout(version.file);
        if (codexRolloutVersion(record, version.file) !== version.value) throw unavailable();
        const sibling = version.file.endsWith(".zst")
          ? version.file.slice(0, -4)
          : version.file + ".zst";
        proof = {
          index: version.index,
          alternateFiles: observeReadDeliveryExecutables([sibling]),
          rollout,
        };
      }
    } else if (this.sessions.codexHistoricalSettings) {
      try {
        const history = this.sessions.codexHistoricalSettings(
          record.native_id,
          record.workspace,
          track ? (observed) => (proof = observed) : undefined,
        );
        policy = history ? history.nativePolicy : unconfirmedCodexNativePolicy;
      } catch (error) {
        if (observe) throw error;
        policy = unconfirmedCodexNativePolicy;
      }
    }

    const directoryRelations = [
      ...(directories?.proof() ?? []),
      ...(proof?.directoryRelations ?? []),
    ];
    if (proof && directories) proof = { ...proof, directoryRelations };
    const fingerprint = JSON.stringify([
      record.native_id,
      record.workspace_id,
      policy ?? null,
      directoryRelations,
    ]);
    if (!current && observe) {
      current = { fingerprint, latest: fingerprint, generation: Symbol() };
      const reference = new WeakRef(current);
      this.#decisions.set(record.id, reference);
      this.#collected.register(current, { id: record.id, reference });
    } else if (current && current.latest !== fingerprint) {
      current.latest = fingerprint;
      this.#publish(current);
    }
    if (observe && current) {
      const decision = current;
      const generation = decision.generation;
      captureReadDeliveryHistory({
        proof,
        current: () =>
          !decision.pending &&
          !this.workspaceResume.attachmentPending(record.id) &&
          this.#decisions.get(record.id)?.deref() === decision &&
          generation === decision.generation &&
          fingerprint === decision.fingerprint,
      });
    }
    return policy;
  }

  attachmentChanged(id: string): void {
    const current = this.#decisions.get(id)?.deref();
    if (current) current.generation = Symbol();
  }

  #version(
    record: ManagedRecord,
    observe: boolean,
    directories?: ReturnType<typeof beginReadDeliveryDirectoryRelations>,
  ) {
    const index = observe ? observeReadDeliveryHistoryIndex(this.sessions.codexHome()) : undefined;
    try {
      const parent = directories
        ? this.sessions.verifiedCodexSubagentParent(
            record.id,
            record.native_id!,
            record.workspace,
            (left, right) =>
              directories.compare("native-confirmation-in-workspace", left, right).matches,
          )
        : this.sessions.verifiedCodexSubagentParent(record.id, record.native_id!, record.workspace);
      const file = parent.transcript;
      const value = codexRolloutVersion(record, file);
      return value ? { value, file, index } : undefined;
    } catch {
      return;
    }
  }

  #publish(decision: Decision): void {
    if (decision.pending || this.#commit(decision)) return;
    decision.pending = this.#retry(decision).finally(() => (decision.pending = undefined));
  }

  #commit(decision: Decision): boolean {
    const publish = () => {
      decision.fingerprint = decision.latest;
      decision.generation = Symbol();
    };
    try {
      writeReadDeliveryFacts(this.dataDir, publish);
      return true;
    } catch (error) {
      if (!(error instanceof ReadDeliveryError)) throw error;
      if (error.reason === "busy") return false;
      if (error.reason !== "unavailable") throw error;
      // An authority which has lost its instance cannot spend the older tickets.
      publish();
      return true;
    }
  }

  async #retry(decision: Decision): Promise<void> {
    do {
      await delay(10, undefined, { ref: false });
    } while (!this.#commit(decision));
  }
}
