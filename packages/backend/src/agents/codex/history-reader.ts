import {
  REMOTE_ERROR_CODES,
  sessionHistoryReadReason,
  type ConversationBlockIdentity,
  type SessionCollection,
} from "@agentkib/runtime-protocol";
import { createHmac, randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { within } from "../../files";
import { readManagedEventIdentities } from "../../managed-ledger";
import type { ConversationEvent } from "../../session-events";
import { canonicalize, pathIdentity } from "../../paths";
import { readCodexDocument } from "../../session-document-providers";
import { HistoryIndexLockedError, TranscriptPathChangedError } from "../../session-history-errors";
import { sqliteLockFailure } from "../../sqlite-lock-timing";
import { isSessionLogVersion } from "../../session-log-reader";
import { currentTask } from "../../task-executor";
import {
  withSessionDirectory,
  type SessionHistoryContext,
  type SessionHistoryProvider,
} from "../../sessions/history-provider";
import { codexRollouts } from "./codex-rollout-files";
import {
  codexRolloutPath,
  continuesCodexRollout,
  readCodexRolloutProof,
  sameRolloutStorage,
  sameRolloutVersion,
  type CodexRolloutProof,
} from "./codex-rollout-proof";
import { codexWorkerDispatchOutput } from "./codex-worker-dispatch-history";
import type { ManagedRecord } from "./managed-records";

function historyReadLock(error: unknown) {
  const lock = sqliteLockFailure(error);
  if (!lock) return;
  return new Error(
    lock === "busy" ? REMOTE_ERROR_CODES.operationBusy : REMOTE_ERROR_CODES.sessionBusy,
    { cause: error },
  );
}

function historyIndexError(error: unknown, revalidating = false): Error {
  const locked = historyReadLock(error);
  if (locked) return revalidating ? new HistoryIndexLockedError(error, locked.message) : locked;
  if (
    error instanceof Error &&
    (error.name === "AbortError" || sessionHistoryReadReason(error.message))
  )
    return error;
  if (error instanceof Error && error.message === "codex-state-database-changed")
    return new TranscriptPathChangedError();
  const { code, errcode } = (error ?? {}) as NodeJS.ErrnoException & { errcode?: number };
  if (code === "ENOENT" || code === "ENOTDIR")
    return new Error(REMOTE_ERROR_CODES.historyReadMissing, { cause: error });
  // PERM, READONLY, CORRUPT, CANTOPEN, AUTH and NOTADB describe unreadable sources.
  if (
    code === "EACCES" ||
    code === "EPERM" ||
    code === "EIO" ||
    code === "ELOOP" ||
    (code === "ERR_SQLITE_ERROR" && [3, 8, 11, 14, 23, 26].includes((errcode ?? 0) & 0xff))
  )
    return new Error(REMOTE_ERROR_CODES.transcriptUnreadable, { cause: error });
  // Preserve unknown evidence for the shared classifier. A registered busy reason
  // is only emitted for an observed SQLite lock.
  if (error instanceof Error) return error;
  return new Error("codex-history-index-unverified", { cause: error });
}

function readHistoryIndex<T>(read: () => T, revalidating = false): T {
  try {
    return read();
  } catch (error) {
    throw historyIndexError(error, revalidating);
  }
}

function missingHistoryIndex(incomplete: boolean): Error {
  return new Error(
    incomplete ? REMOTE_ERROR_CODES.transcriptUnreadable : REMOTE_ERROR_CODES.historyReadMissing,
  );
}

async function withPlainRollout<T>(
  file: string,
  read: (plain: string) => T | Promise<T>,
): Promise<T> {
  const task = currentTask();
  task?.checkpoint();
  let plain: string;
  try {
    plain = await codexRollouts.plain(file, task?.signal);
  } catch (error) {
    throw historyReadLock(error) ?? error;
  }
  task?.checkpoint();
  return read(plain);
}

const MAX_MANAGED_MESSAGE_CHOICES = 4096;
type ManagedMessageChoice = Pick<ConversationEvent, "id" | "images" | "attachment_count">;
type ManagedMessageScope = Pick<
  ManagedRecord,
  "id" | "native_id" | "workspace_id" | "home" | "cwd"
>;
type ManagedRolloutScope = {
  binding: string;
  scope: string;
  proof?: CodexRolloutProof;
  readNative?: true;
};

function managedMessageScope(record: ManagedMessageScope) {
  return JSON.stringify([
    record.id,
    record.native_id,
    record.workspace_id,
    record.home,
    record.cwd,
  ]);
}

function managedMessageKey(
  nativeId: ManagedMessageScope["native_id"],
  sourceScope: string,
  id: unknown,
  turnId: unknown,
  kind: unknown,
) {
  if (
    !nativeId ||
    typeof id !== "string" ||
    id.length > 256 ||
    typeof turnId !== "string" ||
    turnId.length > 256 ||
    (kind !== "user-message" && kind !== "agent-message")
  )
    return undefined;
  return JSON.stringify([sourceScope, turnId, kind, id]);
}

/** Continue using the ID already exposed by history or live preview in this runtime. */
export class ManagedCodexHistory {
  #choices = new Map<string, ManagedMessageChoice | null>();
  #rollouts = new Map<string, ManagedRolloutScope>();
  #rolloutRevision = 0;

  #identitySecret = randomBytes(32);

  #token(purpose: string, value: string): string {
    return createHmac("sha256", this.#identitySecret)
      .update(purpose)
      .update(value)
      .digest()
      .subarray(0, 16)
      .toString("base64url");
  }

  #rollout(record: ManagedMessageScope): ManagedRolloutScope {
    const binding = managedMessageScope(record);
    const previous = this.#rollouts.get(record.id);
    if (previous?.binding === binding) return previous;
    const rollout = { binding, scope: this.#token("scope:", binding) };
    this.#rollouts.set(record.id, rollout);
    return rollout;
  }

  sourceScope(record: ManagedMessageScope): string {
    return this.#rollout(record).scope;
  }

  hasReadNative(record: ManagedMessageScope) {
    const rollout = this.#rollouts.get(record.id);
    return rollout?.binding === managedMessageScope(record) && rollout.readNative === true;
  }

  markNativeRead(record: ManagedMessageScope) {
    this.#rollout(record).readNative = true;
  }

  nativePage(record: ManagedMessageScope) {
    let verifiedScope: string | undefined;
    return {
      options: {
        codexManagedMessageIds: true,
        codexRolloutVerified: async (proof: CodexRolloutProof, warnings: readonly string[]) => {
          verifiedScope = await this.observeRollout(record, proof, warnings);
        },
      },
      scope: () => verifiedScope,
    };
  }

  async observeRollout(
    record: ManagedMessageScope,
    proof: CodexRolloutProof,
    warnings: readonly string[],
  ): Promise<string> {
    const rollout = this.#rollout(record);
    const previous = rollout.proof;
    if (previous && sameRolloutVersion(previous, proof)) return rollout.scope;
    const replaced = previous && !(await continuesCodexRollout(previous, proof));
    if (!(await isSessionLogVersion(proof.file, proof.storage)))
      throw new Error(REMOTE_ERROR_CODES.historyReadFailed);
    if (this.#rollouts.get(record.id) !== rollout) throw new TranscriptPathChangedError();
    if (rollout.proof !== previous) {
      if (rollout.proof && sameRolloutVersion(rollout.proof, proof)) return rollout.scope;
      throw new Error(REMOTE_ERROR_CODES.historyReadFailed);
    }
    // An incomplete scan of the same file cannot prove earlier rows are obsolete.
    // Keep the previous proof so a later clean read can still detect a rewrite.
    if (replaced && sameRolloutStorage(previous, proof) && warnings.length) return rollout.scope;
    if (replaced)
      rollout.scope = this.#token(
        "scope:",
        JSON.stringify([rollout.binding, ++this.#rolloutRevision]),
      );
    rollout.proof = proof;
    return rollout.scope;
  }

  #blockIdentity(scope: string, key: string): ConversationBlockIdentity {
    // Separate UI identity from the row's transport ID, which may change on eviction.
    return {
      scope,
      message: this.#token("message:", key),
      index: 0,
      kind: "text",
    };
  }

  #choice(key: string): ManagedMessageChoice | null | undefined {
    const choice = this.#choices.get(key);
    if (choice !== undefined) {
      this.#choices.delete(key);
      this.#choices.set(key, choice);
    }
    return choice;
  }

  #remember(key: string, value: ManagedMessageChoice | null): void {
    this.#choices.delete(key);
    this.#choices.set(key, value);
    if (this.#choices.size > MAX_MANAGED_MESSAGE_CHOICES)
      this.#choices.delete(this.#choices.keys().next().value!);
  }

  rows(
    dataDir: string,
    record: ManagedMessageScope,
    rows: ConversationEvent[],
    scope = this.sourceScope(record),
  ) {
    const candidates = rows.flatMap(({ codexManagedMessage }) =>
      codexManagedMessage ? [codexManagedMessage.itemId] : [],
    );
    const managed = candidates.length
      ? new Map(
          readManagedEventIdentities(dataDir, record.id, candidates).map((row) => [
            row.event_id,
            row,
          ]),
        )
      : undefined;
    return rows.map(({ codexManagedMessage, ...event }) => {
      if (!codexManagedMessage || codexManagedMessage.turnId !== event.turn_id) return event;
      const { itemId, turnId } = codexManagedMessage;
      const key = managedMessageKey(record.native_id, scope, itemId, turnId, event.kind);
      if (key === undefined) return event;
      const choice = this.#choice(key);
      const identity = managed?.get(itemId);
      const block_identity = this.#blockIdentity(scope, key);
      // Older readers still get the verified image references in live upserts.
      // A newer history read can renew an expired reference or explicitly clear it.
      if (choice && event.images !== undefined) {
        choice.images = event.images;
        choice.attachment_count = event.attachment_count;
      }
      // A corrupt or conflicting ledger entry cannot change the wire ID. The
      // rollout's own proof still identifies this particular turn and role.
      if (identity && (identity.turn_id !== turnId || identity.kind !== event.kind))
        return { ...event, block_identity };
      if (choice) return { ...event, id: choice.id, block_identity };
      // The rollout may be ahead of turn/started, or may already hold the
      // complete text for an item whose native ID was shown by a live preview.
      const id = choice === null || identity ? itemId : event.id;
      if (!identity || choice === null)
        this.#remember(key, {
          id,
          ...(event.images && { images: event.images }),
          attachment_count: event.attachment_count,
        });
      return { ...event, id, block_identity };
    });
  }

  liveItem(record: ManagedMessageScope, event: Record<string, unknown>) {
    const scope = this.sourceScope(record);
    const key = managedMessageKey(record.native_id, scope, event.id, event.turn_id, event.kind);
    if (key === undefined) return event;
    const choice = this.#choice(key);
    if (choice === null) this.#choices.delete(key); // A durable item has replaced the preview.
    const block_identity = this.#blockIdentity(scope, key);
    if (!choice || choice.id === event.id) return { ...event, block_identity };
    const { id, images, attachment_count } = choice;
    return {
      ...event,
      id,
      block_identity,
      ...(images && { images }),
      attachment_count: Math.max(Number(event.attachment_count) || 0, attachment_count),
    };
  }

  preview(record: ManagedMessageScope, params: Record<string, unknown>) {
    const itemId = typeof params.itemId === "string" ? params.itemId : undefined;
    const scope = this.sourceScope(record);
    const key = managedMessageKey(record.native_id, scope, itemId, params.turnId, "agent-message");
    if (key === undefined) return { itemId };
    const choice = this.#choice(key);
    if (choice === undefined) this.#remember(key, null);
    return { itemId: choice?.id ?? itemId, block_identity: this.#blockIdentity(scope, key) };
  }

  /** A full rollout message can arrive before the live preview for that same item. */
  hasCompletePreview(record: ManagedMessageScope, value: unknown): boolean {
    if (
      !value ||
      typeof value !== "object" ||
      !("method" in value) ||
      value.method !== "item/agentMessage/delta" ||
      !("params" in value) ||
      !value.params ||
      typeof value.params !== "object"
    )
      return false;
    const params = value.params as Record<string, unknown>;
    if (params.threadId !== record.native_id) return false;
    const key = managedMessageKey(
      record.native_id,
      this.sourceScope(record),
      params.itemId,
      params.turnId,
      "agent-message",
    );
    return key !== undefined && !!this.#choice(key);
  }
}

export function createCodexHistoryReader({
  codex,
  nativeHistory,
  store,
  paging,
  imageScope,
  codexRefHint,
  verifiedCodexSubagentParent,
}: SessionHistoryContext): SessionHistoryProvider {
  function historyDirectory(nativeRef: string, allowUnwritten = false, revalidating = false) {
    return readHistoryIndex(() => {
      const transcript = codex.indexedHistoryRollout(nativeRef);
      if (transcript !== undefined)
        return { cwd: codex.historyDirectory(nativeRef, transcript), transcript };
      if (!allowUnwritten) throw new Error(REMOTE_ERROR_CODES.historyReadMissing);
    }, revalidating);
  }
  async function indexedSource(
    id: string,
    workspace: string | null,
    collection?: SessionCollection,
  ) {
    let matchedIndexRow = false;
    const matches = (nativeRef: string) => {
      if (store.id("codex", nativeRef) !== id) return false;
      matchedIndexRow = true;
      return true;
    };
    let hint: string | undefined;
    try {
      hint = store.nativeRefHint?.(id) ?? codex.knownIndexedRef(id) ?? (await codexRefHint?.(id));
    } catch (error) {
      throw historyIndexError(error);
    }
    const listing = readHistoryIndex(() =>
      codex.list(workspace, {
        ...(collection === undefined ? {} : { collection }),
        nativeRef: hint,
        matches,
        busyTimeoutMs: 0,
      }),
    );
    const source = listing.sessions.find(
      (candidate) =>
        (collection === undefined || candidate.collection === collection) &&
        matches(candidate.session.native_ref),
    );
    if (!source && !matchedIndexRow) throw missingHistoryIndex(listing.incomplete);
    if (source) codex.rememberIndexedRef(id, source.session.native_ref);
    return source;
  }

  return {
    list(workspace, matches) {
      const listing = codex.list(workspace, { matches });
      return {
        sessions: listing.sessions.map(withSessionDirectory),
        incomplete: listing.incomplete,
      };
    },
    catalogListing() {
      const listing = codex.list(null);
      return {
        sessions: listing.sessions.map((source) => ({
          ...withSessionDirectory(source),
          collection: source.collection,
        })),
        incomplete: listing.incomplete,
      };
    },
    observeCatalog: nativeHistory
      ? (generation, workspaces, sweep) => {
          const { HOME, USERPROFILE, TMPDIR, TEMP, TMP } = codex.environment;
          const environment = { CODEX_HOME: codex.home(), HOME, USERPROFILE, TMPDIR, TEMP, TMP };
          return nativeHistory.observeCodexCatalog({
            generation: JSON.stringify([generation, environment, workspaces]),
            environment,
            workspaces,
            sweep,
          });
        }
      : undefined,
    listCollection(collection, matches) {
      const listing = codex.list(null, { collection, matches });
      return {
        sessions: listing.sessions.map(withSessionDirectory),
        incomplete: listing.incomplete,
      };
    },
    async resolve(id, workspace) {
      const source = await indexedSource(id, workspace);
      return source
        ? { native: withSessionDirectory(source), workspace, transcript: source.transcript }
        : undefined;
    },
    async resolveCollection(id, collection) {
      const source = await indexedSource(id, null, collection);
      return source
        ? { native: source.session, workspace: source.cwd, transcript: source.transcript }
        : undefined;
    },
    nativeHistoryDirectory: historyDirectory,
    nativeDirectorySource(nativeRef, workspace, directory, unavailable) {
      const cwd = canonicalize(directory);
      if (!lstatSync(cwd).isDirectory() || !within(cwd, canonicalize(workspace)))
        throw new Error("session-workspace-mismatch");
      const requireDirectory = (revalidating: boolean) => {
        const identity = historyDirectory(nativeRef, false, revalidating);
        if (!identity || pathIdentity(canonicalize(identity.cwd)) !== pathIdentity(cwd))
          throw new Error("unverified-session-identity");
        return identity.transcript;
      };
      const initial = requireDirectory(false);
      const listing = readHistoryIndex(() =>
        codex.list(null, { nativeRefs: [nativeRef], busyTimeoutMs: 0 }),
      );
      const source = listing.sessions.find(
        (candidate) => candidate.session.native_ref.toLowerCase() === nativeRef.toLowerCase(),
      );
      if (!source) throw missingHistoryIndex(listing.incomplete);
      if (source.session.origin === "auxiliary") throw new Error(unavailable);
      const expectedPath = codexRolloutPath(source.transcript).logicalPath;
      if (codexRolloutPath(initial).logicalPath !== expectedPath)
        throw new TranscriptPathChangedError();
      const verifyIndex = () => {
        const indexed = requireDirectory(true);
        if (codexRolloutPath(indexed).logicalPath !== expectedPath)
          throw new TranscriptPathChangedError();
        return indexed;
      };
      return {
        native: source.session,
        transcript: source.transcript,
        cwd,
        verify: verifyIndex,
        async captureTranscriptIdentity() {
          const before = await readCodexRolloutProof(source.transcript);
          return async () => {
            const indexed = verifyIndex();
            const after = await readCodexRolloutProof(indexed, before);
            if (after !== before && !(await continuesCodexRollout(before, after)))
              throw new TranscriptPathChangedError();
            return after;
          };
        },
      };
    },
    async events({
      native,
      workspace,
      offset,
      count,
      transcript,
      retain,
      imageScanBudget,
      codexManagedMessageIds,
    }) {
      let file = transcript;
      if (!file) {
        currentTask()?.checkpoint();
        const listing = readHistoryIndex(() => codex.list(null, { nativeRef: native.native_ref }));
        const source = listing.sessions.find(
          (value) => value.session.native_ref === native.native_ref,
        );
        if (!source) throw missingHistoryIndex(listing.incomplete);
        file = source.transcript;
      }
      // Extract a plain rollout for backwards pages with the original transcript offsets.
      const rollout = codexRolloutPath(file);
      return withPlainRollout(file, (plain) =>
        paging.readTranscript(
          plain,
          offset,
          count,
          "codex",
          {
            workspace,
            cwd: native.cwd ?? workspace,
            codexManagedMessageIds,
            rollout,
            toolOutput: codexWorkerDispatchOutput,
          },
          retain,
          imageScope(native, workspace),
          imageScanBudget,
        ),
      );
    },
    async image({ native, workspace, imageId, transcript }) {
      if (!transcript) throw new Error(REMOTE_ERROR_CODES.sessionImageUnavailable);
      return withPlainRollout(transcript, (plain) =>
        paging.image(plain, imageId, imageScope(native, workspace)),
      );
    },
    async document({ summary, transcript }) {
      if (!transcript) throw new Error("Codex session is no longer available");
      return withPlainRollout(transcript, (plain) =>
        readCodexDocument(summary as Parameters<typeof readCodexDocument>[0], plain),
      );
    },
    subagentParent({ native, workspace }, sessionId) {
      return verifiedCodexSubagentParent(sessionId, native.native_ref, workspace);
    },
    collectSubagentCandidates(parent, candidates) {
      const seen = new Set([parent.nativeId]);
      let parents = new Set([parent.nativeId]);
      for (let depth = 0; depth < 8 && candidates.length < 128; depth++) {
        const listing = readHistoryIndex(() =>
          codex.list(parent.workspace, { parents, limit: 128 - candidates.length }),
        );
        const next = new Set<string>();
        for (const source of listing.sessions) {
          if (seen.has(source.session.native_ref) || !source.session.spawned_by_session_id)
            continue;
          seen.add(source.session.native_ref);
          next.add(source.session.native_ref);
          candidates.push({
            nativeId: source.session.native_ref,
            parentNativeId: source.session.spawned_by_session_id,
            name: source.session.title ?? "",
            transcript: source.transcript,
            startedAt: source.session.created_at ?? undefined,
          });
        }
        if (!next.size) break;
        parents = next;
      }
    },
    clear: () => codex.clearIndexedRefs(),
  };
}
