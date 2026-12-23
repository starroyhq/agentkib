import type { z } from "zod";
import { HostReadRefusal, REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { messageText } from "../../session-events";
import { within } from "../../files";
import { acquireManagedSessionLease } from "../../managed-session-lock";
import type { managedControlSchema } from "../../sessions/control-admission";
import type { QueueReadWitness } from "../../sessions/queue-read-world";
import {
  captureReadDeliveryDirectories,
  captureReadDeliveryScope,
  setReadDeliverySourceKind,
} from "../../sessions/read-delivery-observation";
import {
  assertReadDeliveryDirectory,
  requireReadDeliveryDirectory,
  type ReadDeliveryDirectoryIdentity,
} from "../../sessions/read-delivery-source";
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
  assertOwnerWaitBinding,
  type CodexOwnerWait,
} from "./owner-wait";

type NativeQueueRunner = {
  homeIdentity: string;
  nativeDirectory?: ReadDeliveryDirectoryIdentity;
  session: CodexAppServerSession;
  queueVerified: boolean | null;
  retiring?: boolean;
  retirementFailed?: boolean;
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
const nativePageReadProof = Symbol("verified native queue page unavailable");
type NativeQueueObservation =
  | { kind: "page"; page: NativeQueuePage; directory: ReadDeliveryDirectoryIdentity }
  | { kind: "owner-wait"; page: NativeQueuePage; directory?: never }
  | {
      kind: "page-unavailable";
      error: unknown;
      directory: ReadDeliveryDirectoryIdentity;
      confirmation: ReadDeliveryDirectoryIdentity;
      [nativePageReadProof]: true;
    };
type NativeQueueConnection = {
  session: CodexAppServerSession;
  directory: ReadDeliveryDirectoryIdentity;
};

export type HostedCodexQueueRead = {
  scope: { nativeId: string; workspaceId: string };
  withoutNative?: CodexAppServerSession;
  list(readNative: () => Promise<NativeQueueObservation>): Promise<QueueReadResult>;
};
type CloseColdReader = () => Promise<void>;

type ColdQueueReader = {
  key: string;
  ready: Promise<NativeQueueConnection | undefined>;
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
    open: (setClose: (close: CloseColdReader) => void) => Promise<NativeQueueConnection>,
    readPage: (connection: NativeQueueConnection) => Promise<NativeQueueObservation>,
    refresh: () => Promise<NativeQueueObservation>,
  ): Promise<NativeQueueObservation> {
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
    if (reader && reader.key !== key)
      throw new HostReadRefusal("session-managed-by-another-runtime", "temporary");
    const current: ColdQueueReader = reader ?? {
      key,
      readers: 0,
      ready: Promise.resolve().then(() =>
        current.writer
          ? undefined
          : open((close) => {
              current.close = close;
            }),
      ),
    };
    if (!reader) this.#readers.set(sessionId, current);
    current.readers++;
    let preservingRefusal = false;
    try {
      const session = await current.ready;
      // Reuse the connection, but take an independent snapshot for each caller.
      if (session) {
        const page = await readPage(session);
        if (!current.writer) return page;
      }
    } catch (error) {
      preservingRefusal = error instanceof HostReadRefusal;
      if (preservingRefusal || !current.writer) throw error;
    } finally {
      if (--current.readers === 0) {
        const closing = this.#close(sessionId, current);
        if (preservingRefusal) await closing.catch(() => {});
        else await closing;
      }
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
  const stored = managedRecordInWorkspace(host.dataDir, host.store, request.sessionId);
  if (request.ownerWaitOnly && !personalWait) {
    if (stored?.archived) throw new HostReadRefusal("session-archived", "ineligible");
    if (!stored && !indexedCodexQueueSource(host.store, request.sessionId))
      throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
    const workspaceId =
      stored?.workspace_id ?? host.store.sessions.get(request.sessionId)?.workspace_id;
    if (!workspaceId)
      throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
    captureReadDeliveryScope(request.sessionId, workspaceId);
    setReadDeliverySourceKind("owner-wait-empty");
    return { data: [], complete: true, nextCursor: null };
  }

  const indexedGeneration = stored ? undefined : host.indexGeneration();
  const originalHome = personalWait ? codexQueueHome(personalWait, options) : undefined;
  if (originalHome) captureReadDeliveryDirectories(originalHome.directory);
  const record =
    stored ?? (personalWait && (await options.inactiveRecord(request.sessionId, null)));
  if (!record || (!stored && !indexedCodexQueueSource(host.store, request.sessionId)))
    throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
  if (record.archived) throw new HostReadRefusal("session-archived", "ineligible");
  const binding = captureCodexQueueRead(host, record, options, indexedGeneration);
  if (originalHome && binding.homeIdentity !== originalHome.homeIdentity)
    throw new HostReadRefusal(REMOTE_ERROR_CODES.codexHomeChanged);
  if (
    hosted &&
    (hosted.scope.nativeId !== binding.nativeId || hosted.scope.workspaceId !== record.workspace_id)
  )
    throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");

  // The hosted plan applies the display limit after merging both queues.
  const resident = options.runner(request.sessionId);
  const residentDirectory =
    !request.ownerWaitOnly && resident?.session.connected
      ? assertResidentQueueBinding(resident, binding, binding.nativeId)
      : undefined;
  if (hosted?.withoutNative && (!residentDirectory || resident?.session !== hosted.withoutNative))
    throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
  if (residentDirectory && resident) {
    observeResidentRead(witness, resident, () => options.runner(request.sessionId));
    captureReadDeliveryDirectories(residentDirectory);
  }
  setReadDeliverySourceKind(residentDirectory ? "native" : "registered");
  const nativeRequest = hosted ? { ...request, limit: undefined } : request;
  const read = async (): Promise<NativeQueueObservation> => {
    if (personalWait)
      return {
        kind: "owner-wait",
        page: await readCodexOwnerWaitQueue(
          nativeRequest,
          host,
          options,
          record,
          binding,
          personalWait,
        ),
      };
    const outcome = await readBoundCodexNativeQueue(
      nativeRequest,
      host,
      options,
      record,
      binding,
      !!hosted,
      witness,
    );
    if (outcome.directory) {
      captureReadDeliveryDirectories(outcome.directory);
      if (outcome.kind === "page-unavailable") captureReadDeliveryDirectories(outcome.confirmation);
      setReadDeliverySourceKind(outcome.kind === "page-unavailable" ? "partial" : "native");
    }
    return outcome;
  };
  const assertCurrent = () => {
    if (originalHome) assertReadDeliveryDirectory(originalHome.directory);
    if (residentDirectory && resident) {
      if (resident !== options.runner(request.sessionId) || !resident.session.connected)
        throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
      assertResidentQueueBinding(resident, binding, binding.nativeId);
    }
    binding.assertCurrent();
  };
  let page: QueueReadResult;
  try {
    page = await (hosted ? hosted.list(read) : read().then(requireQueuePage));
  } catch (error) {
    if (!(error instanceof HostReadRefusal)) assertCurrent();
    throw error;
  }
  assertCurrent();
  if (!witness.current())
    throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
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
  assertOwnerWaitBinding(waiting, source, options.assertHome);
  const paused = options.ownerWait.paused(waiting);
  const runner = options.runner(request.sessionId);
  const native =
    !request.ownerWaitOnly &&
    runner?.session.connected &&
    runner.queueVerified === true &&
    runner.state.nativeId === binding.nativeId
      ? await readResidentQueue(
          request.sessionId,
          binding,
          Math.max(1, (request.limit ?? 100) - 1),
          runner,
          options,
          false,
        ).then(requireQueuePage)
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
    options.ownerWait.paused(current) !== paused
  )
    throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
  assertOwnerWaitBinding(current, source, options.assertHome);
  if (native?.reason === "queue-too-large") return native;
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
  binding: CodexQueueReadBinding,
  limit: number,
  runner: Runner,
  options: NativeQueueOptions<Runner>,
  allowPartial: boolean,
) {
  const directory = assertResidentQueueBinding(runner, binding, binding.nativeId);
  const page = await readNativeQueuePage(
    { session: runner.session, directory },
    binding,
    limit,
    allowPartial,
  );
  if (options.runner(sessionId) !== runner || !runner.session.connected)
    throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
  return page;
}

function requireQueuePage(observation: NativeQueueObservation): NativeQueuePage {
  if (observation.kind === "page-unavailable") throw observation.error;
  return observation.page;
}

export function assertResidentQueueBinding(
  runner: Pick<
    NativeQueueRunner,
    "homeIdentity" | "state" | "nativeDirectory" | "retiring" | "retirementFailed"
  >,
  binding: Pick<CodexQueueReadBinding, "homeIdentity" | "workspace">,
  nativeId: string | null | undefined,
): ReadDeliveryDirectoryIdentity {
  if (runner.homeIdentity !== binding.homeIdentity)
    throw new HostReadRefusal(REMOTE_ERROR_CODES.codexHomeChanged);
  if (!nativeId || runner.state.nativeId !== nativeId)
    throw new HostReadRefusal("native-session-unconfirmed", "ineligible");
  if (runner.retiring)
    throw new HostReadRefusal(
      runner.retirementFailed
        ? REMOTE_ERROR_CODES.controlOutcomeUnconfirmed
        : REMOTE_ERROR_CODES.sessionRetiring,
    );

  const directory = runner.nativeDirectory;
  if (!directory)
    throw new HostReadRefusal(REMOTE_ERROR_CODES.codexSessionDirectoryUnverified, "ineligible");
  assertReadDeliveryDirectory(directory);
  if (!within(directory.canonical, binding.workspace))
    throw new HostReadRefusal("codex-context-outside-workspace", "ineligible");
  return directory;
}

async function readNativeQueueThread(
  session: CodexAppServerSession,
  { nativeId, workspace }: CodexQueueReadBinding,
  role: "native-directory" | "native-confirmation" = "native-directory",
) {
  const response = await session.request("thread/read", {
    threadId: nativeId,
    includeTurns: false,
  });
  const thread = isObject(response) ? response.thread : null;
  if (!isObject(thread) || thread.id !== nativeId)
    throw new HostReadRefusal("thread-identity-mismatch", "ineligible");
  if (typeof thread.cwd !== "string")
    throw new HostReadRefusal("codex-context-outside-workspace", "ineligible");
  const directory = requireReadDeliveryDirectory(role, thread.cwd);
  if (!within(directory.canonical, workspace))
    throw new HostReadRefusal("codex-context-outside-workspace", "ineligible");
  return directory;
}

async function readNativeQueuePage(
  { session, directory }: NativeQueueConnection,
  binding: CodexQueueReadBinding,
  limit: number,
  allowPartial: boolean,
): Promise<NativeQueueObservation> {
  assertReadDeliveryDirectory(directory);
  let page;
  try {
    page = await readManagedQueue(session, binding.nativeId, limit);
  } catch (error) {
    if (!allowPartial || error instanceof HostReadRefusal) throw error;
    const current = await readNativeQueueThread(session, binding, "native-confirmation");
    if (current.identity !== directory.identity)
      throw new HostReadRefusal(REMOTE_ERROR_CODES.codexSessionDirectoryUnverified, "ineligible");
    assertReadDeliveryDirectory(directory);
    binding.assertCurrent();
    return {
      kind: "page-unavailable",
      error,
      directory,
      confirmation: current,
      [nativePageReadProof]: true,
    };
  }
  assertReadDeliveryDirectory(directory);
  return { kind: "page", page, directory };
}

function observeResidentRead(
  witness: QueueReadWitness,
  selected: NativeQueueRunner,
  current: () => NativeQueueRunner | undefined,
): void {
  witness.observe("queue", () => {
    const runner = current();
    return runner === selected && runner.session.connected
      ? JSON.stringify([
          runner.state.nativeId,
          runner.queueVerified,
          runner.homeIdentity,
          runner.retiring,
          runner.retirementFailed,
        ])
      : false;
  });
}

async function readBoundCodexNativeQueue<Runner extends NativeQueueRunner>(
  request: { sessionId: string; limit?: number },
  host: NativeQueueHost,
  options: NativeQueueOptions<Runner>,
  record: ManagedRecord,
  binding: CodexQueueReadBinding,
  allowPartial: boolean,
  witness: QueueReadWitness,
): Promise<NativeQueueObservation> {
  const { home, cwd, key } = binding;
  binding.assertCurrent();
  if (record.released) throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionReleased, "released");
  let runner = options.runner(request.sessionId);
  if (runner && !runner.session.connected) {
    await options.closeRunner(request.sessionId, runner);
    runner = undefined;
  }
  if (runner?.session.connected) {
    assertResidentQueueBinding(runner, binding, binding.nativeId);
    observeResidentRead(witness, runner, () => options.runner(request.sessionId));
    if (runner.queueVerified === false)
      throw new HostReadRefusal("unsupported-codex-cli-version", "ineligible");
    return readResidentQueue(
      request.sessionId,
      binding,
      request.limit ?? 100,
      runner,
      options,
      allowPartial,
    );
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
        if (!executable) throw new HostReadRefusal("codex-cli-unavailable", "temporary");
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
        if (!session.connected)
          throw new HostReadRefusal("session-runner-unavailable", "temporary");
        const directory = await readNativeQueueThread(session, binding);
        return { session, directory };
      } catch (error) {
        const closing = close();
        if (error instanceof HostReadRefusal) await closing.catch(() => {});
        else await closing;
        throw error;
      }
    },
    (session) => readNativeQueuePage(session, binding, request.limit ?? 100, allowPartial),
    () => readBoundCodexNativeQueue(request, host, options, record, binding, allowPartial, witness),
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
