import { createHash } from "node:crypto";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { z } from "zod";
import { stableJson } from "../../sessions/control-admission";
import {
  quitWorkBlocked,
  quitWorkReason,
  type NoteQuitWorkReason,
} from "../../sessions/quit-work-result";
import { CodexAppServerError, type CodexAppServerSession } from "./codex-app-server";
import { isCodexAccountModelRejection } from "./codex-account-model-access";
import { managedTurnMode, managedTurnSettings } from "./managed-policy";
import { CodexRunnerAccountChanged } from "./codex-runner-credentials";
import { CODEX_AUTH_UNAVAILABLE, type CodexAccountStartupProbe } from "./codex-send-auth";
import { readCodexRecoveryQueue } from "./codex-worker-restart";
import type { ManagedRecord } from "./managed-records";

export const codexQuitEvidence = z.strictObject({
  turnId: z.string().min(1).max(256),
  nativeId: z.uuid(),
  workspaceId: z.string().min(1).max(256),
  createdAt: z.string().max(128),
  settings: z.string().length(64),
  history: z.string().max(256).nullable(),
  manualOnly: z.literal(true).optional(),
});
export type CodexQuitEvidence = z.infer<typeof codexQuitEvidence>;

function verifiedCodexQuitHistory(
  evidence: CodexQuitEvidence,
  upgrade: boolean,
  read: (requireUnmatchedAbort: boolean) => string | null | undefined,
) {
  const recoverOlderHistory = upgrade && evidence.history === null;
  if (!recoverOlderHistory && evidence.history === null) return;
  const history = read(recoverOlderHistory);
  if (history && (recoverOlderHistory || history === evidence.history)) return history;
}

type QuitRunner = {
  session: Pick<CodexAppServerSession, "connected">;
  retiring?: boolean;
  state: { nativeId: string | null; status: string; turnsStarted: number };
};

export class CodexQuitRecovery {
  constructor(
    private readonly dependencies: {
      read: (id: string) => ManagedRecord | null;
      blocked: (id: string) => boolean;
      cwd: (record: ManagedRecord) => string;
      history: (
        record: ManagedRecord,
        evidence: CodexQuitEvidence,
        recoverOlderHistory: boolean,
      ) => string | null | undefined;
      runner: (id: string) => QuitRunner | undefined;
      writer: (record: ManagedRecord) => string | null;
      model: (record: ManagedRecord, cwd: string, turn: string) => boolean;
    },
  ) {}

  #record(id: string, evidence: CodexQuitEvidence) {
    const record = this.dependencies.read(id);
    if (
      !record ||
      record.released ||
      record.archived ||
      record.created_at !== evidence.createdAt ||
      record.native_id !== evidence.nativeId ||
      record.workspace_id !== evidence.workspaceId ||
      this.dependencies.blocked(id)
    )
      return;
    this.dependencies.cwd(record);
    return record;
  }

  history(record: ManagedRecord, evidence: CodexQuitEvidence, recoverOlderHistory = false) {
    return this.dependencies.history(record, evidence, recoverOlderHistory);
  }

  ready(id: string, evidence: CodexQuitEvidence, upgrade = false, note?: NoteQuitWorkReason) {
    const record = this.#record(id, evidence);
    if (!record)
      return quitWorkBlocked(undefined, note, REMOTE_ERROR_CODES.quitWorkEvidenceChanged);
    const busy = this.dependencies.runner(id)
      ? REMOTE_ERROR_CODES.codexOwnerBusy
      : this.dependencies.writer(record);
    if (busy)
      return quitWorkBlocked(
        undefined,
        note,
        quitWorkReason(busy) ?? REMOTE_ERROR_CODES.codexOwnerCheckUnavailable,
      );
    const history = verifiedCodexQuitHistory(evidence, upgrade, (recoverOlderHistory) =>
      this.history(record, evidence, recoverOlderHistory),
    );
    if (history) return { record, evidence: { ...evidence, history } };
    return quitWorkBlocked(undefined, note, REMOTE_ERROR_CODES.quitWorkEvidenceChanged);
  }

  canReopen(id: string, evidence: CodexQuitEvidence) {
    const record = this.#record(id, evidence);
    return (
      !!record && this.dependencies.model(record, this.dependencies.cwd(record), evidence.turnId)
    );
  }

  preflight = (
    id: string,
    value: Record<string, unknown>,
    upgrade: boolean,
    note: NoteQuitWorkReason,
  ) => {
    try {
      const evidence = codexQuitEvidence.safeParse(value).data;
      if (!evidence)
        return quitWorkBlocked(
          "skipped" as const,
          note,
          REMOTE_ERROR_CODES.quitWorkEvidenceChanged,
        );
      if (!this.ready(id, evidence, upgrade, note)) return "skipped" as const;
      if (!this.canReopen(id, evidence))
        return quitWorkBlocked(
          "manual-required" as const,
          note,
          REMOTE_ERROR_CODES.modelUnverified,
        );
    } catch (error) {
      return quitWorkBlocked(
        "skipped" as const,
        note,
        quitWorkReason(error) ?? REMOTE_ERROR_CODES.quitWorkEvidenceChanged,
      );
    }
  };

  check = async (
    id: string,
    value: Record<string, unknown>,
    note?: NoteQuitWorkReason,
    upgrade = false,
  ) => {
    try {
      const evidence = codexQuitEvidence.safeParse(value).data;
      if (!evidence) return false;
      if (!evidence.manualOnly) {
        const result = this.preflight(id, evidence, upgrade, (reason) => note?.(reason));
        return result === "manual-required" ? ("open-session" as const) : result === undefined;
      }
      const record = this.#record(id, evidence);
      const runner = this.dependencies.runner(id);
      const owner = record && !runner && this.dependencies.writer(record);
      if (
        record &&
        (runner
          ? runner.session.connected &&
            !runner.retiring &&
            runner.state.nativeId === record.native_id &&
            runner.state.status === "idle" &&
            runner.state.turnsStarted === 0
          : owner === null) &&
        verifiedCodexQuitHistory(evidence, upgrade, (recoverOlderHistory) =>
          this.history(record, evidence, recoverOlderHistory),
        )
      )
        return "open-session" as const;
      return quitWorkBlocked(
        false,
        note,
        (runner ? REMOTE_ERROR_CODES.codexOwnerBusy : quitWorkReason(owner)) ??
          REMOTE_ERROR_CODES.quitWorkEvidenceChanged,
      );
    } catch (error) {
      return quitWorkBlocked(
        false,
        note,
        quitWorkReason(error) ?? REMOTE_ERROR_CODES.quitWorkEvidenceChanged,
      );
    }
  };
}

export function codexQuitQueue(
  runner: { session: CodexAppServerSession; queueVerified: boolean | null },
  record: ManagedRecord,
) {
  return readCodexRecoveryQueue(
    runner.session,
    runner.queueVerified,
    record.native_id,
    managedTurnMode(record),
  );
}

export function codexQuitSettingsProof(
  live: Record<string, unknown>,
  record: ManagedRecord,
  cwd: () => string,
): string | undefined {
  const settings = live.settings;
  if (
    !isObject(settings) ||
    settings.applicationStatus !== "confirmed" ||
    !isObject(settings.current) ||
    typeof settings.current.model !== "string" ||
    (isObject(live.goal) && live.goal.status === "active")
  )
    return;
  if ((settings.current.mode ?? "default") !== (managedTurnMode(record) ?? "default")) return;
  return createHash("sha256")
    .update(stableJson(managedTurnSettings(record, cwd())))
    .digest("hex");
}

export function codexQuitSendOutcome(result: unknown, note?: NoteQuitWorkReason) {
  if (isObject(result) && result.accepted === true) return "continued" as const;
  const reason = quitWorkReason(isObject(result) && (result.reason ?? result.error));
  if (isObject(result) && result.controlOutcome === "unknown") return "unknown" as const;
  if (reason === CODEX_AUTH_UNAVAILABLE || reason === REMOTE_ERROR_CODES.modelUnverified)
    return quitWorkBlocked("manual-required" as const, note, reason);
  if (reason === REMOTE_ERROR_CODES.quitWorkManualRequired)
    return quitWorkBlocked(
      "manual-required" as const,
      note,
      REMOTE_ERROR_CODES.quitWorkQueueUnconfirmed,
    );
  return quitWorkBlocked(
    "skipped" as const,
    note,
    reason ?? REMOTE_ERROR_CODES.quitWorkEvidenceChanged,
  );
}

export class CodexQuitQueueManual extends Error {
  constructor(
    readonly reason:
      | typeof CODEX_AUTH_UNAVAILABLE
      | typeof REMOTE_ERROR_CODES.quitWorkQueueUnconfirmed = REMOTE_ERROR_CODES.quitWorkQueueUnconfirmed,
  ) {
    super(reason);
  }
}

export async function dispatchCodexQuitContinuation(
  session: CodexAppServerSession,
  threadId: string,
  queued: string[] | undefined,
  params: Record<string, unknown>,
  claimDispatch: (step: string) => void,
  assertDispatchable: () => void,
  assertSameTarget: () => void,
  auth: (startupProbe?: CodexAccountStartupProbe) => Promise<void>,
  recheckModel: () => Promise<void>,
  consumeModelPermission: (step: string) => void,
  beforeTurnStart: () => void,
  noteQueueWrite: () => void,
): Promise<unknown> {
  if (!queued) throw new CodexQuitQueueManual();
  await auth("quit-work");
  if (!queued.length)
    return session.request("turn/start", params, () => {
      claimDispatch("turn/start");
      beforeTurnStart();
    });

  const clientUserMessageId = params.clientUserMessageId;
  const queue = () => readManagedQueue(session, threadId, 100);
  const explicitlyRejected = (error: unknown) =>
    !isCodexAccountModelRejection(error) &&
    error instanceof CodexAppServerError &&
    error.code !== undefined &&
    [-32600, -32601, -32602].includes(error.code);
  let added: unknown;
  try {
    // The cancelled native turn keeps the queue paused across cold resume. Codex
    // does not deduplicate add, so write the dispatch receipt before adding once.
    added = await session.request(
      "thread/queue/add",
      { threadId, input: params.input, clientUserMessageId },
      () => {
        claimDispatch("thread/queue/add");
        noteQueueWrite();
      },
    );
  } catch (error) {
    if (explicitlyRejected(error)) throw new CodexQuitQueueManual();
    throw error;
  }
  const item = isObject(added) && isObject(added.queuedSubmission) && added.queuedSubmission;
  if (
    !item ||
    typeof item.id !== "string" ||
    !item.id ||
    item.clientUserMessageId !== clientUserMessageId ||
    queued.includes(item.id)
  )
    throw new Error("unconfirmed-queue-mutation");
  const id = item.id;
  const ordered = [id, ...queued];
  const matches = async (ids: string[]) => {
    const current = await queue();
    return (
      current.complete &&
      current.data.length === ids.length &&
      current.data.every((row, index) => row.id === ids[index]) &&
      current.data[ids.indexOf(id)]?.clientUserMessageId === clientUserMessageId
    );
  };
  const abandon = async (reason?: CodexQuitQueueManual["reason"]) => {
    // Only this queued item is ours to remove. Verify that the start was
    // never submitted or was explicitly refused before falling back to manual.
    const current = await queue();
    if (
      !current.complete ||
      !current.data.some((row) => row.id === id && row.clientUserMessageId === clientUserMessageId)
    )
      throw new Error("unconfirmed-queue-mutation");
    await session.request(
      "thread/queue/delete",
      { threadId, queuedSubmissionId: id },
      assertSameTarget,
    );
    const after = await queue();
    if (
      !after.complete ||
      after.data.some((row) => row.id === id || row.clientUserMessageId === clientUserMessageId)
    )
      throw new Error("unconfirmed-queue-mutation");
    throw new CodexQuitQueueManual(reason);
  };
  if (!(await matches([...queued, id]))) return abandon();
  await recheckModel();
  try {
    await session.request(
      "thread/queue/reorder",
      { threadId, queuedSubmissionIds: ordered },
      () => {
        assertDispatchable();
        consumeModelPermission("thread/queue/reorder");
      },
    );
  } catch (error) {
    if (error instanceof CodexRunnerAccountChanged) return abandon(CODEX_AUTH_UNAVAILABLE);
    if (explicitlyRejected(error)) return abandon();
    throw error;
  }
  if (!(await matches(ordered))) return abandon();
  try {
    await auth();
  } catch {
    return abandon(CODEX_AUTH_UNAVAILABLE);
  }
  await recheckModel();
  try {
    return await session.request("thread/queue/start", { threadId, queuedSubmissionId: id }, () => {
      assertDispatchable();
      consumeModelPermission("thread/queue/start");
      beforeTurnStart();
    });
  } catch (error) {
    if (error instanceof CodexRunnerAccountChanged) return abandon(CODEX_AUTH_UNAVAILABLE);
    if (explicitlyRejected(error)) return abandon();
    throw error;
  }
}

export async function readManagedQueue(
  session: Pick<CodexAppServerSession, "request">,
  nativeId: string,
  limit: number,
) {
  const rows: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  while (true) {
    const page = await session.request("thread/queue/list", {
      threadId: nativeId,
      cursor,
      limit: 100,
    });
    if (!isObject(page) || !Array.isArray(page.data) || page.data.some((item) => !isObject(item)))
      throw new Error("invalid-native-queue");
    rows.push(...(page.data as Record<string, unknown>[]));
    if (rows.length > Math.min(100, limit))
      return { data: [], complete: false, reason: "queue-too-large" };
    const next = page.nextCursor;
    if (next === null || next === undefined)
      return { data: rows, nextCursor: null, complete: true };
    if (typeof next !== "string" || !next || seen.has(next) || page.data.length === 0)
      throw new Error("invalid-native-queue-cursor");
    seen.add(next);
    cursor = next;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
