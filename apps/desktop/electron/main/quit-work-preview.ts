import { workStoppedByQuit, type HomeSession } from "@agentkib/session-catalog";
import {
  REMOTE_ERROR_CODES as codes,
  RUNTIME_METHODS,
  type QuitWorkDecision,
  type QuitWorkPreview,
} from "@agentkib/runtime-protocol";
import { QUIT_ADMISSION_TIMEOUT_MS } from "@agentkib/backend/local-runtime-ipc";
import type { LocalRuntimeTraceEvent } from "@agentkib/backend/local-runtime-trace";
import type { QuitRequest } from "../api";
import {
  RuntimeRequestError,
  type RuntimeHost,
  type RuntimeStop,
  type RuntimeStopReason,
} from "./runtime-host";
import type { IpcRegistrar } from "./ipc/registrar";
import { requireBoolean, requireString } from "./ipc/validation";

export function quitListParams(includeTerminalResults: unknown) {
  return includeTerminalResults === undefined
    ? {}
    : { includeTerminalResults: requireBoolean(includeTerminalResults, "includeTerminalResults") };
}

export function registerQuitWorkIpc(forward: IpcRegistrar["forward"]): void {
  forward("agentkib:home:interrupted-quit-work", RUNTIME_METHODS.quitWorkList, quitListParams);
  forward(
    "agentkib:home:resume-interrupted-quit-work",
    RUNTIME_METHODS.quitWorkResume,
    (value: unknown) => ({ id: requireString(value, "id") }),
  );
}

type QuitWorkReads = {
  peers?: () => Promise<number>;
  prepare: () => Promise<QuitWorkPreview>;
  catalog: () => Promise<readonly HomeSession[] | undefined> | undefined;
  record?: (event: LocalRuntimeTraceEvent) => void;
};

export async function cancelRuntimeQuit(runtime: Pick<RuntimeHost, "request">): Promise<void> {
  await runtime.request(RUNTIME_METHODS.quitWorkPrepare, { cancelAdmission: true });
}

export async function prepareUpdateQuit(
  admit: () => false | Promise<(() => Promise<void>) | undefined> | undefined,
  quitting: () => boolean,
): Promise<() => Promise<void>> {
  const cancel = await admit();
  return async () => {
    if (!quitting() && cancel) await cancel();
  };
}

export function quitWorkConfirmation(
  request: QuitRequest | undefined,
  input: unknown,
  trustedMainFrame: boolean,
): QuitWorkDecision | undefined {
  if (input === undefined && !request?.ticket) return;
  const decision = input as Partial<QuitWorkDecision> | undefined;
  if (
    !trustedMainFrame ||
    !request?.ticket ||
    decision?.ticket !== request.ticket ||
    typeof decision.resume !== "boolean"
  )
    throw new Error("Quit work confirmation no longer matches");
  return { ticket: request.ticket, resume: decision.resume };
}

export function quitRuntimeDisposition(
  decision: QuitWorkDecision | undefined,
  reason: RuntimeStopReason | undefined,
  allowUnconfirmed: boolean,
): RuntimeStop | undefined {
  if (!reason) return decision;
  return {
    reason,
    ...(allowUnconfirmed && { allowUnconfirmed: true }),
    ...(decision && { quitWork: decision }),
  };
}

export async function admitRuntimeQuit(
  runtime: Pick<RuntimeHost, "request">,
  reserve: boolean,
  {
    ticket,
    allowUnconfirmed = false,
    deadline = QUIT_ADMISSION_TIMEOUT_MS,
  }: {
    ticket?: string;
    allowUnconfirmed?: boolean;
    deadline?: number;
  } = {},
): Promise<(() => Promise<void>) | undefined> {
  const method = RUNTIME_METHODS.quitWorkPrepare;
  const cancel = () => cancelRuntimeQuit(runtime);
  const request = runtime
    .request<{ allowed: boolean }>(method, {
      admission: { ticket, reserve, ...(allowUnconfirmed && { allowUnconfirmed: true }) },
    })
    .then(
      (reply) => reply?.allowed,
      () => undefined,
    );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const allowed = await Promise.race([
      request,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), deadline);
      }),
    ]);
    if (allowed === true) return reserve ? cancel : undefined;
    if (allowed === undefined && allowUnconfirmed) return;
    if (allowed === undefined && reserve)
      void request.then((late) => {
        // A timed-out request can still have reserved the host. Release that reservation.
        if (late === true) return cancel().catch(() => undefined);
      });
    throw new Error(codes.quitWorkQueueUnconfirmed);
  } finally {
    clearTimeout(timer);
  }
}

/** The catalog fallback can warn about work. Only a verified runtime preview carries a ticket. */
export async function readDesktopQuitWork(
  read: QuitWorkReads,
  deadline = QUIT_ADMISSION_TIMEOUT_MS,
): Promise<QuitRequest> {
  let partial: QuitRequest | undefined;
  async function prepare(): Promise<QuitRequest> {
    if (((await read.peers?.().catch(() => 0)) ?? 0) > 0) return { work: [] };
    let failed = false;
    try {
      const preview = await read.prepare();
      const work = preview.work.map(({ title, agent, resumable, reason }) => ({
        title,
        agent,
        resumable,
        ...(reason && { reason }),
      }));
      const prepared = {
        work,
        ticket: preview.ticket,
        resumeByDefault: preview.resumeByDefault,
        ...(preview.reason && { reason: preview.reason }),
      };
      if (!preview.reason || preview.reason === codes.quitWorkQueueUnconfirmed) return prepared;
      if (preview.ticket && preview.reason === codes.quitWorkPlanUnavailable) partial = prepared;
      failed = true;
    } catch (error) {
      // An older runtime can relay the catalog without implementing preparation.
      failed = !(error instanceof RuntimeRequestError && error.code === -32601);
    }
    const sessions = await read.catalog();
    const work = sessions
      ? workStoppedByQuit(sessions)
          .filter((session) => session.continuation?.executionLocation === "agentkib")
          .slice(0, 50)
          .map((session) => ({ title: session.title ?? "", agent: session.agent }))
      : [];
    if (partial) {
      const listed = new Set(
        partial.work.map(({ title, agent }) => JSON.stringify([agent, title])),
      );
      return {
        ...partial,
        work: [
          ...partial.work,
          ...work.filter(({ title, agent }) => !listed.has(JSON.stringify([agent, title]))),
        ],
      };
    }
    return { work, ...((failed || !sessions) && { reason: codes.quitWorkPlanUnavailable }) };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const started = performance.now();
  try {
    const request = await Promise.race([
      prepare().catch(() => partial ?? { work: [], reason: codes.quitWorkPlanUnavailable }),
      new Promise<QuitRequest>((resolve) => {
        timer = setTimeout(
          () => resolve(partial ?? { work: [], reason: codes.deadlineExceeded }),
          deadline,
        );
      }),
    ]);
    if (request.reason)
      read.record?.({
        kind: "request",
        method: RUNTIME_METHODS.quitWorkPrepare,
        stage: "host-admission",
        durationMs: performance.now() - started,
        outcome: request.work.length ? "partial" : "failed",
        reason: request.reason,
      });
    return request;
  } finally {
    clearTimeout(timer);
  }
}
