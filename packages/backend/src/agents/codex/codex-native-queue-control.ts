import type { z } from "zod";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { messageText } from "../../session-events";
import { within } from "../../files";
import { acquireManagedSessionLease } from "../../managed-session-lock";
import { canonicalize } from "../../paths";
import type { managedControlSchema } from "../../sessions/control-admission";
import type { QueueReadWitness } from "../../sessions/queue-read-world";
import { assertReadDeliverySource } from "../../sessions/read-delivery-ipc";
import { captureReadDeliverySource } from "../../sessions/read-delivery-observation";
import type { BackendStore } from "../../store";
import { CodexAppServerSession } from "./codex-app-server";
import { readManagedQueue } from "./codex-quit-work";
import { managedRecordInWorkspace, type ManagedRecord } from "./managed-records";
import {
  captureCodexQueueRead,
  codexQueueHome,
  indexedCodexQueueSource,
  type CodexQueueReadBinding,
  type QueueDirectoryChecks,
} from "./codex-queue-read-binding";
import {
  OWNER_WAIT_PAUSED,
  OWNER_WAIT_REASON,
  ownerWaitBindingReason,
  type CodexOwnerWait,
} from "./owner-wait";

type NativeQueueRunner = {
  homeIdentity: string;
  session: CodexAppServerSession;
  queueVerified: boolean | null;
  state: { nativeId: string | null };
};

type NativeQueueHost = {
  dataDir: string;
  environment: NodeJS.ProcessEnv;
  runtimeBootId: string;
  store: BackendStore;
  indexGeneration(): bigint;
  assertOpen(): void;
};

type NativeQueueOptions<Runner extends NativeQueueRunner> = QueueDirectoryChecks & {
  ownerWait: Pick<CodexOwnerWait, "observe" | "paused">;
  inactiveRecord(sessionId: string, stored: ManagedRecord | null): Promise<ManagedRecord>;
  runner(sessionId: string): Runner | undefined;
  closeRunner(sessionId: string, runner: Runner): Promise<void>;
  executable(): string | null;
  trackSession(session: CodexAppServerSession, release: (() => void) | undefined): void;
  coldReads: CodexColdQueueReads;
};

type NativeQueuePage = Awaited<ReturnType<typeof readManagedQueue>>;
type QueueReadResult = Omit<NativeQueuePage, "reason"> & { reason?: string | null };

export type HostedCodexQueueRead = {
  scope: { nativeId: string; workspaceId: string };
  list(readNative: () => Promise<NativeQueuePage>): Promise<QueueReadResult>;
};
type CloseColdReader = () => Promise<void>;

type ColdQueueReader = {
  key: string;
  ready: Promise<CodexAppServerSession>;
  readers: number;
  close?: CloseColdReader;
  closing?: Promise<void>;
  writer?: Promise<void>;
};

export class CodexColdQueueReads {
  #readers = new Map<string, ColdQueueReader>();
  #writers = new Map<string, Promise<void>>();

  async acquireWriterLease(dataDir: string, sessionId: string) {
    if (this.#writers.has(sessionId)) throw new Error("session-managed-by-another-runtime");
    let resumeReads!: () => void;
    const writer = new Promise<void>((resolve) => {
      resumeReads = resolve;
    });
    this.#writers.set(sessionId, writer);
    const finishHandoff = () => {
      this.#writers.delete(sessionId);
      resumeReads();
    };
    try {
      const reader = this.#readers.get(sessionId);
      if (reader) {
        // Close the temporary read-only process, including any in-flight RPC.
        // Its normal close bound applies even if a read requests more pages.
        reader.writer = writer;
        await this.#close(sessionId, reader);
      }
      const unlock = acquireManagedSessionLease(dataDir, sessionId);
      let held = true;
      return {
        get held() {
          return held;
        },
        release() {
          if (!held) return;
          held = false;
          unlock();
        },
        finishHandoff,
      };
    } catch (error) {
      finishHandoff();
      throw error;
    }
  }

  #close(sessionId: string, reader: ColdQueueReader): Promise<void> {
    return (reader.closing ??= Promise.resolve()
      .then(async () => {
        if (!reader.close) await reader.ready.catch(() => undefined);
        await reader.close?.();
      })
      .finally(() => this.#readers.delete(sessionId)));
  }

  async read(
    sessionId: string,
    key: string,
    open: (setClose: (close: CloseColdReader) => void) => Promise<CodexAppServerSession>,
    nativeId: string,
    limit: number,
    refresh: () => Promise<NativeQueuePage>,
  ): Promise<NativeQueuePage> {
    let reader = this.#readers.get(sessionId);
    while (reader?.closing && !this.#writers.has(sessionId)) {
      await reader.closing;
      reader = this.#readers.get(sessionId);
    }
    const writer = this.#writers.get(sessionId);
    if (writer) {
      await writer;
      return refresh();
    }
    if (reader && reader.key !== key) throw new Error("session-managed-by-another-runtime");
    const current: ColdQueueReader = reader ?? {
      key,
      readers: 0,
      ready: Promise.resolve().then(() => {
        if (current.writer) throw new Error("session-runner-unavailable");
        return open((close) => {
          current.close = close;
        });
      }),
    };
    if (!reader) this.#readers.set(sessionId, current);
    current.readers++;
    try {
      const session = await current.ready;
      // Reuse the connection, but take an independent snapshot for each caller.
      const page = await readManagedQueue(session, nativeId, limit);
      if (!current.writer) return page;
    } catch (error) {
      if (!current.writer) throw error;
    } finally {
      if (--current.readers === 0) await this.#close(sessionId, current);
    }
    await current.writer;
    return refresh();
  }
}

/** Compatibility: Keep existing native queue ownership. */
export async function listManagedCodexNativeQueue<Runner extends NativeQueueRunner>(
  request: { sessionId: string; limit?: number; ownerWaitOnly?: true },
  host: NativeQueueHost,
  options: NativeQueueOptions<Runner>,
  witness: QueueReadWitness,
  hosted?: HostedCodexQueueRead,
): Promise<QueueReadResult> {
  const waiting = options.ownerWait.observe(request.sessionId);
  const personalWait = waiting && !waiting.worker ? waiting : undefined;
  if (request.ownerWaitOnly && !personalWait) return { data: [], complete: true, nextCursor: null };

  const stored = managedRecordInWorkspace(host.dataDir, host.store, request.sessionId);
  const indexedGeneration = stored ? undefined : host.indexGeneration();
  const originalHome = personalWait ? codexQueueHome(personalWait, options) : undefined;
  if (originalHome) captureReadDeliverySource(originalHome);
  const record =
    stored ?? (personalWait && (await options.inactiveRecord(request.sessionId, null)));
  if (!record || (!stored && !indexedCodexQueueSource(host.store, request.sessionId)))
    throw new Error("session-unavailable");
  if (record.archived) throw new Error("session-archived");
  const binding = captureCodexQueueRead(host, record, options, indexedGeneration);
  captureReadDeliverySource(binding);
  if (originalHome && binding.homeIdentity !== originalHome.homeIdentity)
    throw new Error(REMOTE_ERROR_CODES.codexHomeChanged);
  if (
    hosted &&
    (hosted.scope.nativeId !== binding.nativeId || hosted.scope.workspaceId !== record.workspace_id)
  )
    throw new Error(REMOTE_ERROR_CODES.sessionUnavailable);

  // The hosted plan applies the display limit after merging both queues.
  const resident = options.runner(request.sessionId);
  if (resident?.session.connected && resident.homeIdentity !== binding.homeIdentity)
    throw new Error(REMOTE_ERROR_CODES.codexHomeChanged);
  const nativeRequest = hosted ? { ...request, limit: undefined } : request;
  const read = () =>
    personalWait
      ? readCodexOwnerWaitQueue(nativeRequest, host, options, record, binding, personalWait)
      : readBoundCodexNativeQueue(nativeRequest, host, options, record, binding);
  let page: QueueReadResult;
  try {
    page = await (hosted ? hosted.list(read) : read());
  } finally {
    assertReadDeliverySource(originalHome);
    binding.assertCurrent();
  }
  if (!witness.current()) throw new Error(REMOTE_ERROR_CODES.sessionUnavailable);
  return page;
}

async function readCodexOwnerWaitQueue<Runner extends NativeQueueRunner>(
  request: { sessionId: string; limit?: number; ownerWaitOnly?: true },
  host: NativeQueueHost,
  options: NativeQueueOptions<Runner>,
  source: ManagedRecord,
  binding: CodexQueueReadBinding,
  waiting: NonNullable<ReturnType<CodexOwnerWait["observe"]>>,
): Promise<NativeQueuePage> {
  const reason = ownerWaitBindingReason(waiting, source, options.assertHome);
  if (reason) throw new Error(reason);
  const paused = options.ownerWait.paused(waiting);
  const runner = options.runner(request.sessionId);
  const native =
    !request.ownerWaitOnly &&
    runner?.session.connected &&
    runner.queueVerified === true &&
    runner.state.nativeId === binding.nativeId
      ? await readResidentQueue(
          request.sessionId,
          binding.nativeId,
          Math.max(1, (request.limit ?? 100) - 1),
          runner,
          options,
        )
      : undefined;
  const current = options.ownerWait.observe(request.sessionId);
  if (
    !current ||
    current.request.requestId !== waiting.request.requestId ||
    current.acceptedAt !== waiting.acceptedAt ||
    current.request.deviceId !== waiting.request.deviceId ||
    current.delivering !== waiting.delivering ||
    current.bootId !== waiting.bootId ||
    current.worker ||
    options.ownerWait.paused(current) !== paused ||
    ownerWaitBindingReason(current, source, options.assertHome)
  )
    throw new Error(REMOTE_ERROR_CODES.sessionUnavailable);
  return {
    complete: native?.complete ?? true,
    nextCursor: null,
    data: [
      {
        id: waiting.request.requestId,
        ownerWait: true,
        ownerWaitDeviceId: waiting.request.deviceId ?? "desktop-local",
        ownerWaitWorkspaceId: waiting.workspaceId,
        status: waiting.delivering ? "unknown" : "pending",
        reason: waiting.delivering
          ? "control-outcome-unconfirmed"
          : paused
            ? OWNER_WAIT_PAUSED
            : OWNER_WAIT_REASON,
        input: waiting.request.input ?? [{ type: "text", text: waiting.request.text ?? "" }],
        actions: {
          update: { available: false, reason: OWNER_WAIT_REASON },
          delete: {
            available: !waiting.delivering || waiting.bootId !== host.runtimeBootId,
          },
        },
      },
      ...(request.limit === 1 ? [] : (native?.data ?? [])),
    ],
  };
}

async function readResidentQueue<Runner extends NativeQueueRunner>(
  sessionId: string,
  nativeId: string,
  limit: number,
  runner: Runner,
  options: NativeQueueOptions<Runner>,
) {
  const page = await readManagedQueue(runner.session, nativeId, limit);
  if (options.runner(sessionId) !== runner || !runner.session.connected)
    throw new Error(REMOTE_ERROR_CODES.sessionUnavailable);
  return page;
}

async function readBoundCodexNativeQueue<Runner extends NativeQueueRunner>(
  request: { sessionId: string; limit?: number },
  host: NativeQueueHost,
  options: NativeQueueOptions<Runner>,
  record: ManagedRecord,
  binding: CodexQueueReadBinding,
): Promise<NativeQueuePage> {
  const { home, cwd, workspace, nativeId, key } = binding;
  binding.assertCurrent();
  if (record.released) throw new Error(REMOTE_ERROR_CODES.sessionReleased);
  let runner = options.runner(request.sessionId);
  if (runner && !runner.session.connected) {
    await options.closeRunner(request.sessionId, runner);
    runner = undefined;
  }
  if (runner?.session.connected) {
    if (runner.homeIdentity !== binding.homeIdentity)
      throw new Error(REMOTE_ERROR_CODES.codexHomeChanged);
    if (nativeId !== runner.state.nativeId) throw new Error("native-session-unconfirmed");
    if (runner.queueVerified === false) throw new Error("unsupported-codex-cli-version");
    return readResidentQueue(request.sessionId, nativeId, request.limit ?? 100, runner, options);
  }

  // Overlapping readers can share a connection only within this captured binding.
  return options.coldReads.read(
    request.sessionId,
    key,
    async (setClose) => {
      let release: (() => void) | undefined;
      let session: CodexAppServerSession | undefined;
      let closing: Promise<void> | undefined;
      const close = () =>
        (closing ??= (async () => {
          try {
            await session?.close();
          } finally {
            if (!session || session.closed) release?.();
          }
        })());
      try {
        release = acquireManagedSessionLease(host.dataDir, request.sessionId);
        binding.assertCurrent();
        const executable = options.executable();
        if (!executable) throw new Error("codex-cli-unavailable");
        host.assertOpen();
        session = await CodexAppServerSession.start(
          executable,
          cwd,
          home,
          { ...process.env, ...host.environment },
          undefined,
          (started) => {
            session = started;
            options.trackSession(started, release);
            setClose(close);
          },
        );
        host.assertOpen();
        binding.assertCurrent();
        if (!session.connected) throw new Error("session-runner-unavailable");
        const response = await session.request("thread/read", {
          threadId: nativeId,
          includeTurns: false,
        });
        const thread = isObject(response) ? response.thread : null;
        if (!isObject(thread) || thread.id !== nativeId)
          throw new Error("thread-identity-mismatch");
        if (typeof thread.cwd !== "string" || !within(canonicalize(thread.cwd), workspace))
          throw new Error("codex-context-outside-workspace");
        return session;
      } catch (error) {
        await close();
        throw error;
      }
    },
    nativeId,
    request.limit ?? 100,
    () => readBoundCodexNativeQueue(request, host, options, record, binding),
  );
}

/** Validate a mutation against a complete native queue before preparing its RPC. */
export async function prepareManagedCodexQueueMutation(
  request: Pick<
    z.infer<typeof managedControlSchema>,
    "operation" | "queuedSubmissionId" | "queuedSubmissionIds"
  >,
  threadId: string,
  session: Pick<CodexAppServerSession, "request">,
  input: () => Promise<Record<string, unknown>[]>,
  expectedQueuedText?: string,
) {
  const queue = await readManagedQueue(session, threadId, 100);
  const rows = queue.data.filter(isObject);
  if (!queue.complete) throw new Error("queue-too-large");
  if (request.operation === "queue-update") {
    const target = rows.find((row) => row.id === request.queuedSubmissionId);
    if (
      expectedQueuedText !== undefined &&
      (!target || target !== rows.at(-1) || messageText(target.input) !== expectedQueuedText)
    )
      throw new Error(REMOTE_ERROR_CODES.queueItemUnavailableDetail);
    if (!target) throw new Error("queued-submission-unavailable");
    if (
      !Array.isArray(target.input) ||
      target.input.length !== 1 ||
      !isObject(target.input[0]) ||
      target.input[0].type !== "text" ||
      String(target.input[0].text ?? "").startsWith("User attached file ")
    )
      throw new Error("queue-attachments-edit-unsupported");
    return {
      method: "thread/queue/update",
      params: { threadId, queuedSubmissionId: request.queuedSubmissionId, input: await input() },
    };
  } else if (request.operation === "queue-delete") {
    if (!rows.some((row) => row.id === request.queuedSubmissionId))
      throw new Error("queued-submission-unavailable");
    return {
      method: "thread/queue/delete",
      params: { threadId, queuedSubmissionId: request.queuedSubmissionId },
    };
  } else {
    const current = rows.map((row) => row.id).filter((id): id is string => typeof id === "string");
    const desired = request.queuedSubmissionIds ?? [];
    if (
      current.length !== desired.length ||
      new Set(desired).size !== desired.length ||
      current.some((id) => !desired.includes(id))
    )
      throw new Error("stale-queue-order");
    return {
      method: "thread/queue/reorder",
      params: { threadId, queuedSubmissionIds: desired },
    };
  }
}

/** Confirm the complete native queue after a removal or reorder. */
export async function confirmManagedCodexQueueMutation(
  request: Pick<
    z.infer<typeof managedControlSchema>,
    "operation" | "queuedSubmissionId" | "queuedSubmissionIds"
  >,
  threadId: string,
  session: Pick<CodexAppServerSession, "request">,
) {
  const queue = await readManagedQueue(session, threadId, 100);
  if (!queue.complete) throw new Error("unconfirmed-queue-mutation");
  const confirmed =
    request.operation === "queue-delete"
      ? !queue.data.some((row) => row.id === request.queuedSubmissionId)
      : queue.data.map((row) => row.id).join("\0") ===
        (request.queuedSubmissionIds ?? []).join("\0");
  if (!confirmed) throw new Error("unconfirmed-queue-mutation");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
