import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { readManagedRecord, saveManagedRecord } from "../../managed-ledger";
import {
  executableEvidenceUnavailable,
  type ReadDeliveryExecutables,
} from "../../sessions/read-delivery-executable";
import {
  captureReadDeliveryCredentials,
  readDeliveryObservation,
} from "../../sessions/read-delivery-observation";
import { codexAccountUpdateChangesIdentity, type CodexAppServerSession } from "./codex-app-server";
import { publishCodexReadFacts } from "./codex-follower-read-evidence";
import { codexServerVersion, MINIMUM_CODEX_WRITER_VERSION } from "./codex-runtime-preflight";
import {
  captureCodexSendAccountGeneration,
  codexCredentialSampleVersion,
  codexCredentialVersion,
  invalidateCodexSendAccount,
  sampleCodexCredentialFile,
  watchCodexCredentialSamples,
  type CodexCredentialSample,
} from "./codex-send-auth";

type ResidentCredentialEvidence = {
  version?: string;
  verified: boolean;
  proof?: ReadDeliveryExecutables;
};
type ResidentCredentialScope = { dataDir: string; sessionId: string };
const pendingAccountIdentity = new WeakMap<object, Promise<void>>();

function residentCredentialEvidence(
  home: string,
  sample: CodexCredentialSample,
): ResidentCredentialEvidence {
  return {
    proof: sample.proof,
    verified: sample.absent === true || sample.stat?.isFile() === true,
    version: codexCredentialSampleVersion(home, sample),
  };
}

export class CodexRunnerAccountChanged extends Error {
  constructor() {
    super(REMOTE_ERROR_CODES.sessionRetiring);
  }
}

export class CodexRunnerCredentials {
  readonly #version: string | undefined;
  readonly #startupVerified: boolean;
  #observed?: ResidentCredentialEvidence;
  #published?: ResidentCredentialEvidence;
  #retirement?: Promise<void>;

  static resident(home: string, dataDir: string, sessionId: string): CodexRunnerCredentials {
    return new CodexRunnerCredentials(home, { dataDir, sessionId });
  }

  constructor(
    private readonly home: string,
    private readonly resident?: ResidentCredentialScope,
  ) {
    const initial = resident && residentCredentialEvidence(home, sampleCodexCredentialFile(home));
    this.#observed = this.#published = initial;
    this.#version = initial ? initial.version : codexCredentialVersion(home);
    this.#startupVerified = initial?.verified === true;
  }

  changed(): boolean {
    const version = this.resident
      ? this.#observe(this.resident).version
      : codexCredentialVersion(this.home);
    return this.#version !== version;
  }

  assertCurrent(): void {
    if (this.changed()) throw new CodexRunnerAccountChanged();
  }

  trackUntilClosed(session: Pick<CodexAppServerSession, "once">): void {
    const scope = this.resident;
    if (!scope) return;
    const release = watchCodexCredentialSamples(this.home, (sample) => this.#record(scope, sample));
    session.once("close", release);
  }

  restrictAvailable(features: Record<string, Record<string, unknown>>, owner: object): void {
    if (!this.resident || (!features.send?.available && !features.settings?.available)) return;
    const evidence = this.#observe(this.resident);
    if (readDeliveryObservation.getStore()) {
      if (this.#published !== evidence || pendingAccountIdentity.has(owner))
        throw executableEvidenceUnavailable();
      const currentAccount = captureCodexSendAccountGeneration(owner);
      captureReadDeliveryCredentials({
        proof: evidence.proof,
        current: () => this.#published === evidence && currentAccount(),
      });
    }
    const reason =
      !this.#startupVerified || !evidence.verified
        ? REMOTE_ERROR_CODES.sessionUnavailable
        : evidence.version !== this.#version
          ? REMOTE_ERROR_CODES.sessionRetiring
          : undefined;
    if (reason)
      for (const operation of ["send", "settings"])
        if (features[operation]?.available === true)
          features[operation] = { available: false, reason };
  }

  accountUpdated(owner: object, session: object, reason: unknown, publishUsage: () => void): void {
    const invalidate = () => {
      invalidateCodexSendAccount(session, reason);
      invalidateCodexSendAccount(owner, reason);
    };
    if (!this.resident || !codexAccountUpdateChangesIdentity(reason)) {
      invalidate();
      publishUsage();
      return;
    }
    const pending = publishCodexReadFacts(this.resident.dataDir, undefined, invalidate);
    if (!pending) {
      publishUsage();
      return;
    }
    pendingAccountIdentity.set(owner, pending);
    void pending.then(
      () => {
        if (pendingAccountIdentity.get(owner) === pending) pendingAccountIdentity.delete(owner);
        publishUsage();
      },
      () => {
        // A failed publication leaves protected reads fenced.
      },
    );
  }

  #observe(scope: ResidentCredentialScope): ResidentCredentialEvidence {
    return this.#record(scope, sampleCodexCredentialFile(this.home));
  }

  #record(
    scope: ResidentCredentialScope,
    sample: CodexCredentialSample,
  ): ResidentCredentialEvidence {
    const evidence = residentCredentialEvidence(this.home, sample);
    const previous = this.#observed;
    if (
      previous &&
      previous.version === evidence.version &&
      previous.verified === evidence.verified &&
      previous.proof?.[0]?.[1] === evidence.proof?.[0]?.[1]
    )
      return previous;
    this.#observed = evidence;
    // Order a host-observed change against prepared handoffs, even if the file is restored.
    const publication = publishCodexReadFacts(scope.dataDir, scope.sessionId, () => {
      this.#published = evidence;
    });
    void publication?.catch(() => {
      // Leave the comparison unpublished so protected reads continue to refuse it.
    });
    return evidence;
  }

  retireWhenIdle(
    session: Pick<CodexAppServerSession, "request" | "userAgent">,
    threadId: string | null,
    queueVerified: boolean | null,
    canRetire: () => boolean,
    retire: () => Promise<void>,
  ): Promise<void> | undefined {
    if (!this.changed() || !canRetire()) return;
    return (this.#retirement ??= (async () => {
      // Compatibility: Codex 0.147.0 has no native queue.
      const predatesQueue =
        !queueVerified && codexServerVersion(session.userAgent) === MINIMUM_CODEX_WRITER_VERSION;
      if (!predatesQueue) {
        if (!threadId) return;
        const page = await session
          .request("thread/queue/list", { threadId, cursor: null, limit: 1 }, undefined, 2_500)
          .catch(() => null);
        if (
          !page ||
          typeof page !== "object" ||
          !("data" in page) ||
          !Array.isArray(page.data) ||
          page.data.length !== 0 ||
          ("nextCursor" in page && page.nextCursor != null)
        )
          return;
      }
      if (canRetire()) await retire();
    })().finally(() => {
      this.#retirement = undefined;
    }));
  }
}

/** The next settings/send must use a fresh observation after the old account's server exits. */
export function advanceCodexAccountRevision(dataDir: string, id: string, nativeId: string | null) {
  const record = readManagedRecord(dataDir, id);
  const snapshot = record?.snapshot;
  if (record?.native_id !== nativeId || !snapshot || typeof snapshot !== "object") return;
  const previous = "revision" in snapshot ? snapshot.revision : undefined;
  const revision = (typeof previous === "number" ? previous : 0) + 1;
  saveManagedRecord(dataDir, { ...record, snapshot: { ...snapshot, revision } });
}

export const codexControlUsesAccount = (operation: string) =>
  operation === "settings" || operation === "send";
