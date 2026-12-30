// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publishSessionInvalidation } from "@agentkib/conversation-state";
import { forgetPending, pendingScope, readPending, rememberPending } from "@agentkib/session-ui";
import {
  ApiError,
  WebClient,
  type Access,
  type ConversationCatalog,
  type ConversationClientBridge,
  type ConversationEvent,
  type Live,
  type ResolvedHistoryReference,
} from "@agentkib/web-client";
import type { RemoteErrorCode } from "@agentkib/runtime-protocol";
import { deferred } from "@/test/deferred";
import admissionScenarios from "../../../../../packages/runtime-protocol/test/fixtures/send-admission-scenarios.json";
import { useQueueReadBoundary } from "../../../../../packages/session-ui/src/conversation/sessions/queue-read-access";
import { nextQueueObservationOrder } from "../../../../../packages/session-ui/src/conversation/sessions/queue-read-order";
import {
  bindQueueAction,
  queueWriteGrant,
} from "../../../../../packages/session-ui/src/conversation/sessions/queue-write-grant";
import { useSessionController } from "./conversation/desktop-session-controller";

type Scenario = {
  id: string;
  agent: ConversationCatalog["sessions"][number]["agent"];
  client: string;
  executionMode: Live["executionMode"];
  hostSendAdmissionVersion: number | null;
  liveSendAdmissionVersion?: number | null;
  shown: { revision: number; transcriptTurn?: string };
  timeline: { atMs: number; revision: number; status?: string }[];
  expected: {
    nativeInputs: number;
    outcome: "accepted" | "not-dispatched";
    reason: RemoteErrorCode | null;
    keepDraft: boolean;
    canBlockBeforeHost: boolean;
    automaticRetries: number;
  };
};

const { scenarios } = admissionScenarios as { scenarios: Scenario[] };

const draft = "Continue from the reply";
const device = "this-device";
const attachment = "staged-image";
const quote: ResolvedHistoryReference = {
  reference: {
    sessionId: "session",
    recordId: "answer",
    chunkId: "text",
    sourceRevision: "source",
    start: 0,
    end: 4,
    contentHash: "hash",
  },
  title: "Quoted reply",
  agent: "claude-code",
  kind: "assistant",
  toolName: null,
  content: "Test",
};
beforeEach(() => sessionStorage.clear());
afterEach(cleanup);

type Accepted = { status: "accepted" };

async function open(
  scenario: Scenario & { workspaceId?: string },
  respondToSend: (attempt: number, expectedRevision: number) => Promise<Accepted>,
  respondToStop = async (): Promise<Accepted> => ({ status: "accepted" }),
  respondToSteer = async (): Promise<Accepted> => ({ status: "accepted" }),
  recovery?: {
    attachments?: boolean;
    queueReply?: () => Promise<unknown>;
    queueKinds?: { image: boolean; files: boolean };
    observeCatalog?: boolean;
  },
) {
  const {
    shown,
    hostSendAdmissionVersion,
    liveSendAdmissionVersion = hostSendAdmissionVersion,
  } = scenario;
  const access: Access = {
    status: "approved",
    protocolVersion: 2,
    bootId: "host",
    csrfToken: "test",
    experimentalEnabled: true,
    sendAdmissionVersion: hostSendAdmissionVersion ?? undefined,
    historySearch: true,
    historySearchScope: "workspace",
    device: {
      id: device,
      name: "Desktop",
      send: true,
      approve: true,
      attachments: true,
      ...(recovery && { advancedControl: true }),
      accessMode: "full",
    },
  };
  const shownLive: Live = {
    sessionId: "session",
    executionMode: scenario.executionMode,
    status: "idle",
    workspaceId: scenario.workspaceId,
    approvals: [],
    revision: shown.revision,
    sendAdmissionVersion: liveSendAdmissionVersion ?? undefined,
    sendEnabled: true,
    transcriptTurnId: shown.transcriptTurn,
    ...((hostSendAdmissionVersion || recovery) && { runtimeBootId: "runtime" }),
  };
  let observedLive = shownLive;
  let catalogWorkspace: string | undefined = "workspace";
  let now = 0;
  let sending = false;
  const pendingReads: Partial<
    Record<"live" | "events" | "catalog", () => Promise<Live | undefined>>
  > = {};
  function holdNextRead(kind: "live" | "events" | "catalog", observed?: Live) {
    const entered = deferred<void>();
    const leave = deferred<void>();
    pendingReads[kind] = () => {
      entered.resolve();
      return leave.promise.then(() => observed);
    };
    return { entered: entered.promise, release: leave.resolve, fail: leave.reject };
  }
  let receiveCatalog: ((catalog: ConversationCatalog) => void) | undefined;
  let sessionSubscriptions = 0;
  let holdSnapshot: Promise<void> | undefined;
  const catalog = (): ConversationCatalog => ({
    indexEnabled: true,
    complete: true,
    sessions:
      catalogWorkspace === undefined
        ? []
        : [
            {
              id: shownLive.sessionId,
              agent: scenario.agent,
              availability: "readable",
              workspace_id: catalogWorkspace,
              archived: false,
              sidechain: false,
            },
          ],
  });
  const observeCatalog = (receive: (catalog: ConversationCatalog) => void) => {
    receiveCatalog = receive;
    return () => {
      receiveCatalog = undefined;
    };
  };
  let holdCapabilities: (() => Promise<void>) | undefined;
  let stopCapability = true;
  let notifyControl: (() => void) | undefined;
  let notifyStreamUnavailable: (() => void) | undefined;
  let emitLive: ((patch: Partial<Live>) => void) | undefined;
  let emitSnapshot: ((live: Live) => void) | undefined;
  let emitItem: ((item: ConversationEvent) => void) | undefined;
  const events: ConversationEvent[] = [];
  const calls: string[] = [];
  const writes: {
    sessionId: string;
    requestId: string;
    expectedRevision: number;
    text: string;
    attachmentIds: string[];
    runtimeBootId?: string;
    workspaceId?: string;
  }[] = [];
  const stops: { turnId: string; expectedRevision: number }[] = [];
  const steers: { turnId: string; expectedRevision: number; text: string }[] = [];
  const queueAppends: unknown[] = [];
  const queueDeletes: unknown[] = [];
  const bridge: ConversationClientBridge = {
    async request<Result>(path: string, body?: unknown) {
      const operation = path.split("?")[0]!;
      if (sending) calls.push(operation);
      const respond = (value: unknown) => value as Result;
      if (operation === "send") {
        const write = body as (typeof writes)[number];
        writes.push(write);
        const result = respondToSend(writes.length, write.expectedRevision);
        now = scenario.timeline.at(-1)?.atMs ?? now;
        const acknowledgement = await result;
        return respond({
          ...acknowledgement,
          accepted: true,
          requestId: write.requestId,
          sessionId: write.sessionId,
          runtimeBootId: observedLive.runtimeBootId,
          workspaceId: observedLive.workspaceId,
          operation: "send",
          controlOutcome: "accepted",
        });
      }
      if (operation === "stop") {
        stops.push(body as (typeof stops)[number]);
        return respond(await respondToStop());
      }
      if (
        operation === "managed/action" &&
        (body as { operation?: string })?.operation === "steer"
      ) {
        steers.push(body as (typeof steers)[number]);
        return respond(await respondToSteer());
      }
      if (
        operation === "managed/action" &&
        (body as { operation?: string })?.operation === "queue-add"
      ) {
        queueAppends.push(body);
        if (recovery?.queueReply) return respond(await recovery.queueReply());
        return respond({ accepted: true });
      }
      if (
        operation === "managed/action" &&
        (body as { operation?: string })?.operation === "queue-delete"
      ) {
        queueDeletes.push(body);
        return respond({ accepted: true });
      }
      if (operation === "live" || operation === "events" || operation === "catalog") {
        const hold = pendingReads[operation];
        delete pendingReads[operation];
        if (hold) {
          const observed = await hold();
          if (observed) return respond(observed);
        }
      }
      if (operation === "access") return respond(access);
      if (operation === "live") {
        // The unversioned read endpoint can still be on the last
        // displayed projection while dispatch knows more. W1 exposes the running turn.
        const current =
          sending && (hostSendAdmissionVersion || shown.transcriptTurn)
            ? scenario.timeline.filter(({ atMs }) => atMs <= now).at(-1)
            : undefined;
        return respond({
          ...observedLive,
          revision: current?.revision ?? observedLive.revision,
          ...(current?.status === "running" && { sendEnabled: false, status: "running" }),
        });
      }
      if (operation === "catalog") return respond(catalog());
      if (operation === "events") return respond({ events: [...events], warnings: [] });
      if (operation === "managed/queue" || operation === "codex/queue")
        return respond({
          sessionId: shownLive.sessionId,
          paused: false,
          requiresResume: false,
          data: operation === "codex/queue" ? [{ id: "queued", text: "Queued message" }] : [],
        });
      if (operation === "managed/capabilities") {
        const hold = holdCapabilities;
        holdCapabilities = undefined;
        if (hold) await hold();
        return respond({
          sessionId: shownLive.sessionId,
          executionMode: shownLive.executionMode,
          status: shownLive.status,
          features: {
            send: { available: true },
            stop: { available: stopCapability },
            attachments: { available: true },
            context: { available: true },
            steer: { available: observedLive.status === "running" },
            "queue-add": { available: true, attachmentKinds: recovery?.queueKinds },
            "queue-delete": { available: true },
          },
        });
      }
      if (operation.startsWith("requests/")) return respond({ found: false });
      return respond({ available: false });
    },
    stream(id, handlers) {
      let closed = false;
      const snapshotWait = id ? holdSnapshot : undefined;
      if (id) {
        sessionSubscriptions++;
        holdSnapshot = undefined;
        let seq = 0;
        notifyControl = () => handlers.event("control-changed", JSON.stringify({ sessionId: id }));
        notifyStreamUnavailable = () => handlers.event("unavailable", "{}");
        const emit = (
          type: "state" | "item-upsert" | "snapshot",
          payload: Partial<Live> | ConversationEvent | { live: Live },
        ) =>
          handlers.event(
            "session-event",
            JSON.stringify({
              protocolVersion: 2,
              subscriptionId: "stream",
              sessionId: id,
              runtimeBootId: "runtime",
              epoch: "epoch",
              seq: ++seq,
              cursor: `cursor-${seq}`,
              type,
              payload,
            }),
          );
        emitLive = (patch) => emit("state", patch);
        emitSnapshot = (live) => emit("snapshot", { live });
        emitItem = (item) => {
          events.push(item);
          emit("item-upsert", item);
        };
      }
      queueMicrotask(async () => {
        if (closed) return;
        handlers.open();
        if (snapshotWait) await snapshotWait;
        if (closed) return;
        if (id)
          handlers.event(
            "session-event",
            JSON.stringify({
              protocolVersion: 2,
              subscriptionId: "stream",
              sessionId: id,
              runtimeBootId: "runtime",
              epoch: "epoch",
              seq: 0,
              cursor: "cursor",
              type: "snapshot",
              payload: { live: observedLive },
            }),
          );
      });
      return () => {
        closed = true;
      };
    },
    uploadAttachment: vi.fn(),
  };
  const client = new WebClient(undefined, { type: "same-origin" }, bridge);
  let onSendReady: ((live: Live | undefined) => void) | undefined;
  const view = renderHook(() => {
    const session = useSessionController({
      client,
      embedded: true,
      observeCatalog: recovery?.observeCatalog ? observeCatalog : undefined,
    });
    const queueScope = useQueueReadBoundary({
      ...session,
      current: session.sessions.find((item) => item.id === session.selected),
    });
    useLayoutEffect(() => {
      if (session.canSend) onSendReady?.(session.live);
    });
    return { ...session, queueScope };
  });
  await waitFor(() => expect(view.result.current.sessions).toHaveLength(1));
  await act(async () => view.result.current.choose(shownLive.sessionId));
  await waitFor(() => {
    expect(view.result.current.controlReady).toBe(true);
    expect(view.result.current.capabilities?.features.send?.available).toBe(true);
  });
  act(() => view.result.current.setMessage(draft));

  const send = () => {
    sending = true;
    return view.result.current.control("send", undefined, undefined, undefined, undefined, {
      attachmentIds: [attachment],
    });
  };
  const refocus = () => window.dispatchEvent(new Event("focus"));
  return {
    setHostLive(patch: Partial<Live>) {
      observedLive = { ...observedLive, ...patch };
    },
    revokeSend: () => {
      access.device!.send = false;
    },
    setCatalogWorkspace(workspace: string | undefined) {
      catalogWorkspace = workspace;
    },
    publishCatalog() {
      if (!receiveCatalog) throw new Error("Missing catalog observer");
      receiveCatalog(catalog());
    },
    captureLiveFrame() {
      const emit = emitLive!;
      const snapshot = observedLive;
      return (patch: Partial<Live>) => emit({ ...snapshot, ...patch });
    },
    get sessionSubscriptions() {
      return sessionSubscriptions;
    },
    nextSendReady(expected?: Pick<Live, "revision" | "workspaceId">) {
      const ready = deferred<void>();
      onSendReady = (live) => {
        if (
          expected &&
          (live?.revision !== expected.revision || live.workspaceId !== expected.workspaceId)
        )
          return;
        onSendReady = undefined;
        ready.resolve();
      };
      return ready.promise;
    },
    holdNextSnapshot() {
      const leave = deferred<void>();
      holdSnapshot = leave.promise;
      return leave.resolve;
    },
    publishItem: (item: ConversationEvent) => emitItem!(item),
    calls,
    writes,
    stops,
    invalidateCapabilities: () =>
      publishSessionInvalidation(client, shownLive.sessionId, ["capabilities"]),
    setStopCapability: (available: boolean) => {
      stopCapability = available;
    },
    steers,
    queueAppends,
    queueDeletes,
    view,
    send,
    disconnectStream: () => notifyStreamUnavailable!(),
    holdNextRead,
    refocus,
    refocusDuringHistoryRead() {
      const pending = holdNextRead("events");
      refocus();
      return pending;
    },
    async prepareQueueDelete() {
      const { queueScope } = view.result.current;
      const { generation } = queueScope.getSnapshot();
      const started = nextQueueObservationOrder();
      const { signal } = new AbortController();
      const queue = await client.sessionQueue(shownLive.sessionId, "codex", signal);
      const grant = queueWriteGrant(
        queueScope,
        shownLive.sessionId,
        generation,
        started,
        signal,
        queue,
      );
      expect(grant.isCurrent()).toBe(true);
      const fields = bindQueueAction("queue-delete", grant, { queuedSubmissionId: "queued" });
      return () => view.result.current.runSessionAction("queue-delete", fields);
    },
    sendRecovery() {
      sending = true;
      return view.result.current.control("send", undefined, undefined, undefined, undefined, {
        ...(recovery?.attachments && { attachmentIds: [attachment] }),
      });
    },
    holdCapabilityCheck() {
      const entered = deferred<void>();
      const leave = deferred<void>();
      holdCapabilities = () => {
        entered.resolve();
        return leave.promise;
      };
      return { entered: entered.promise, release: leave.resolve };
    },
    steer() {
      return view.result.current.runSessionAction(
        "steer",
        {
          text: draft,
          turnId: "turn-shown",
          attachmentIds: [attachment],
          historyReferences: [quote.reference],
          resourceIds: ["workspace-file"],
        },
        { historyReferences: [quote], resourceSelections: [Symbol("selected file")] },
      );
    },
    publishLive(patch: Partial<Live>, complete = false) {
      observedLive = { ...observedLive, ...patch };
      emitLive!(complete ? observedLive : patch);
    },
    publishSnapshot(patch: Partial<Live>) {
      observedLive = { ...observedLive, ...patch };
      emitSnapshot!(observedLive);
    },
    startControlRead() {
      const next = holdNextRead("live");
      notifyControl!();
      return next.release;
    },
    notifyControl: () => notifyControl!(),
  };
}

const desktopScenarios = scenarios.filter(({ client }) => client === "desktop");
const displayOnlyCodex = desktopScenarios.find(({ id }) => id === "display-only-while-codex")!;

it.each([
  "unchanged",
  "live denies sending",
  "access denies sending",
  "stream unavailable",
] as const)(
  "keeps current send admission during a slow foreground history read (%s)",
  async (change) => {
    const host = await open(displayOnlyCodex, async () => ({ status: "accepted" }));
    if (change === "live denies sending") host.setHostLive({ sendEnabled: false, revision: 9 });
    if (change === "access denies sending") host.revokeSend();
    const before = host.view.result.current.control;
    const pending = host.refocusDuringHistoryRead();
    try {
      await act(() => pending.entered);
      if (change === "unchanged") expect(host.view.result.current.controlReady).toBe(true);
      if (change === "stream unavailable") act(host.disconnectStream);
      await act(async () => {
        await (change === "unchanged" ? host.sendRecovery() : before("send"));
      });
      expect(host.writes).toHaveLength(change === "unchanged" ? 1 : 0);
      if (change !== "unchanged") expect(host.view.result.current.message).toBe(draft);
    } finally {
      await act(async () => pending.release());
    }
  },
);

it.each(["foreground", "control-changed"] as const)(
  "restores send admission on the next focus without another stream frame after a failed %s read",
  async (source) => {
    const host = await open(displayOnlyCodex, async () => ({ status: "accepted" }));
    const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
    const failedLive = host.holdNextRead("live");
    try {
      await act(async () => {
        if (source === "foreground") host.refocus();
        else host.notifyControl();
        await failedLive.entered;
        failedLive.fail(new ApiError(503, "request_failed"));
      });
      expect(host.view.result.current.controlReady).toBe(false);
      await act(host.sendRecovery);
      expect(host.writes).toHaveLength(0);
      expect(host.view.result.current.message).toBe(draft);

      clock.mockReturnValue(1350);
      const freshLive = host.holdNextRead("live");
      await act(async () => {
        host.refocus();
        await freshLive.entered;
        freshLive.release();
      });
      await act(host.sendRecovery);
      expect(host.writes).toHaveLength(1);
      expect(host.view.result.current.message).toBe("");
    } finally {
      clock.mockRestore();
    }
  },
);

it.each([
  { source: "live", code: "operation_busy" },
  { source: "live", code: "queue-full" },
  { source: "events", code: "operation_busy" },
] as const)(
  "blocks send and queue deletion as soon as $source reports $code",
  async ({ source, code }) => {
    const host = await open(displayOnlyCodex, async () => ({ status: "accepted" }));
    const deleteQueued = await host.prepareQueueDelete();
    const busy = host.holdNextRead(source);
    const sibling = host.holdNextRead(source === "live" ? "events" : "live");
    await act(async () => {
      host.refocus();
      await Promise.all([busy.entered, sibling.entered]);
      busy.fail(new ApiError(409, code));
    });
    try {
      await act(deleteQueued);
      await act(host.sendRecovery);
      expect({
        deletes: host.queueDeletes.length,
        sends: host.writes.length,
        message: host.view.result.current.message,
      }).toEqual({ deletes: 0, sends: 0, message: draft });
    } finally {
      await act(async () => sibling.release());
    }
  },
);

it("does not reuse a pending queue write after contention and fresh verification", async () => {
  const host = await open(displayOnlyCodex, async () => ({ status: "accepted" }));
  const deleteQueued = await host.prepareQueueDelete();
  const capabilityRead = host.holdCapabilityCheck();
  let deleting!: ReturnType<typeof deleteQueued>;
  try {
    await act(async () => {
      deleting = deleteQueued();
      await capabilityRead.entered;
    });
    const live = host.holdNextRead("live");
    await act(async () => {
      const refreshing = host.view.result.current.refresh(false, true);
      await live.entered;
      live.fail(new ApiError(409, "operation_busy"));
      await refreshing;
    });
    await act(async () => host.view.result.current.refresh(false, true));
    expect(host.view.result.current.controlReady).toBe(true);
  } finally {
    await act(async () => {
      capabilityRead.release();
      await deleting;
    });
  }
  expect(host.queueDeletes).toHaveLength(0);
  const deleteWithFreshEvidence = await host.prepareQueueDelete();
  await act(deleteWithFreshEvidence);
  expect(host.queueDeletes).toHaveLength(1);
});

it("does not reuse an in-flight live read after the owner leaves and returns", async () => {
  const host = await open(displayOnlyCodex, async () => ({ status: "accepted" }));
  act(() => host.publishLive({ executionLocation: "agentkib" }));
  const previous = host.view.result.current.live!;
  const reading = host.holdNextRead("live", { ...previous, revision: previous.revision + 5 });
  const history = host.refocusDuringHistoryRead();
  try {
    await act(async () => {
      await reading.entered;
      host.publishLive({ executionLocation: "external", sendEnabled: false });
      host.publishLive({
        executionLocation: "agentkib",
        sendEnabled: false,
        revision: previous.revision + 1,
      });
      reading.release();
    });
    await act(host.sendRecovery);
    expect(host.writes).toHaveLength(0);
    expect(host.view.result.current.message).toBe(draft);
  } finally {
    await act(async () => history.release());
  }
  act(() => host.publishLive({ sendEnabled: true, revision: previous.revision + 2 }));
  await act(host.sendRecovery);
  expect(host.writes).toEqual([
    expect.objectContaining({ expectedRevision: previous.revision + 2 }),
  ]);
});

it("allows deletion with a current queue read while only history is slow", async () => {
  const host = await open(displayOnlyCodex, async () => ({ status: "accepted" }));
  const deleteQueued = await host.prepareQueueDelete();
  const history = host.refocusDuringHistoryRead();
  try {
    await act(() => history.entered);
    await act(deleteQueued);
    expect(host.queueDeletes).toEqual([
      expect.objectContaining({ operation: "queue-delete", queuedSubmissionId: "queued" }),
    ]);
  } finally {
    await act(async () => history.release());
  }
});

it.each(["workspace", undefined])(
  "keeps the draft while same-id catalog rebind invalidates live workspace %s",
  async (workspaceId) => {
    const host = await open({ ...displayOnlyCodex, workspaceId }, async () => ({
      status: "accepted",
    }));
    const oldControl = host.view.result.current.control;
    host.setCatalogWorkspace("second");
    const live = host.holdNextRead("live");
    const history = host.refocusDuringHistoryRead();
    try {
      await act(async () => {
        await Promise.all([live.entered, history.entered]);
      });
      expect(host.view.result.current.sessions[0]?.workspace_id).toBe("second");
      expect(host.view.result.current.live?.workspaceId).toBe(workspaceId);
      await act(host.sendRecovery);
      await act(async () => oldControl("send"));
      expect(host.writes).toHaveLength(0);
      expect(host.view.result.current.message).toBe(draft);
    } finally {
      await act(async () => {
        live.release();
        history.release();
      });
    }
  },
);

it("discards a control-change response observed before a workspace rebind", async () => {
  const host = await open(displayOnlyCodex, async () => ({ status: "accepted" }));
  const obsolete = host.holdNextRead("live", host.view.result.current.live);
  await act(async () => {
    host.notifyControl();
    await obsolete.entered;
  });
  host.setCatalogWorkspace("second");
  host.setHostLive({ workspaceId: "second", revision: 11 });
  try {
    await act(async () => host.view.result.current.refresh(false, true));
    expect(host.view.result.current.live?.workspaceId).toBe("second");
  } finally {
    await act(async () => obsolete.release());
  }
  expect(host.view.result.current.live?.workspaceId).toBe("second");
  await act(host.sendRecovery);
  expect(host.writes).toEqual([expect.objectContaining({ expectedRevision: 11 })]);
});

it("requires a live projection for the new workspace before restoring send admission", async () => {
  const host = await open({ ...displayOnlyCodex, workspaceId: "workspace" }, async () => ({
    status: "accepted",
  }));
  const clock = vi.spyOn(performance, "now").mockReturnValue(1000);
  try {
    host.setCatalogWorkspace("second");
    await act(async () => host.refocus());
    expect(host.view.result.current.sessions[0]?.workspace_id).toBe("second");
    await act(host.sendRecovery);
    expect(host.writes).toHaveLength(0);
    expect(host.view.result.current.message).toBe(draft);

    host.setHostLive({ workspaceId: "second", revision: 11 });
    clock.mockReturnValue(1350);
    await act(async () => host.refocus());
    expect(host.view.result.current.live?.workspaceId).toBe("second");
    await act(host.sendRecovery);
    expect(host.writes).toHaveLength(1);
    expect(host.view.result.current.message).toBe("");
  } finally {
    clock.mockRestore();
  }
});

it.each([
  { outcome: "live busy", source: "live", code: "operation_busy" },
  { outcome: "live queue full", source: "live", code: "queue-full" },
  { outcome: "history busy", source: "events", code: "operation_busy" },
  { outcome: "live disallows sending", source: "live", patch: { sendEnabled: false } },
  {
    outcome: "live reports a different workspace",
    source: "live",
    patch: { workspaceId: "second" },
  },
  { outcome: "live matches the click", source: "live" },
] as const)("rechecks the clicked attachment send while $outcome", async (change) => {
  const host = await open(
    { ...displayOnlyCodex, workspaceId: "workspace" },
    async () => ({
      status: "accepted",
    }),
    undefined,
    undefined,
    { attachments: true },
  );
  const oldLive = host.view.result.current.live!;
  const history = host.holdNextRead("events");
  const currentLive = host.holdNextRead(
    "live",
    change.patch ? { ...oldLive, ...change.patch, revision: oldLive.revision + 2 } : oldLive,
  );
  const heldReply = change.source === "live" ? currentLive : history;
  await act(async () => {
    host.refocus();
    await Promise.all([history.entered, currentLive.entered]);
  });
  const capabilityRead = host.holdCapabilityCheck();
  let sending!: ReturnType<typeof host.send>;
  try {
    await act(async () => {
      sending = host.send();
      await capabilityRead.entered;
    });
    expect(host.writes).toHaveLength(0);
    await act(async () => {
      if (change.code) heldReply.fail(new ApiError(409, change.code));
      else heldReply.release();
    });
    await act(async () => {
      capabilityRead.release();
      await sending;
    });
    const healthy = !change.patch && !change.code;
    expect(host.writes).toEqual(
      healthy
        ? [
            expect.objectContaining({
              expectedRevision: oldLive.revision,
              attachmentIds: [attachment],
              text: draft,
            }),
          ]
        : [],
    );
    expect(host.view.result.current.message).toBe(healthy ? "" : draft);
  } finally {
    await act(async () => {
      capabilityRead.release();
      history.release();
      currentLive.release();
    });
  }
});

it.each(["read first", "stream first"] as const)(
  "keeps a newer live refusal when same-runtime projections arrive %s",
  async (order) => {
    const host = await open(
      { ...displayOnlyCodex, workspaceId: "workspace" },
      async () => ({
        status: "accepted",
      }),
      undefined,
      undefined,
      { attachments: true },
    );
    const oldLive = host.view.result.current.live!;
    const older = oldLive.revision + 1;
    const denied = oldLive.revision + 2;
    const restored = oldLive.revision + 3;
    const history = host.holdNextRead("events");
    const live = host.holdNextRead("live", { ...oldLive, revision: denied, sendEnabled: false });
    const stream = () => host.publishLive({ revision: older, sendEnabled: true }, true);
    try {
      await act(async () => {
        host.refocus();
        await Promise.all([history.entered, live.entered]);
      });
      if (order === "stream first") await act(async () => stream());
      await act(async () => live.release());
      if (order === "read first") await act(async () => stream());
      expect(host.view.result.current.live).toMatchObject({ revision: denied, sendEnabled: false });
      await act(host.sendRecovery);
      expect(host.writes).toHaveLength(0);
      expect(host.view.result.current.message).toBe(draft);
      await act(async () => host.publishLive({ revision: restored, sendEnabled: true }, true));
      await act(host.sendRecovery);
      expect(host.writes).toEqual([expect.objectContaining({ expectedRevision: restored })]);
    } finally {
      await act(async () => {
        live.release();
        history.release();
      });
    }
  },
);

it.each(["live first", "history first", "newer denial before publication"] as const)(
  "retains a draft across a two-stage zero-revision refusal with %s",
  async (order) => {
    const host = await open(
      { ...displayOnlyCodex, agent: "antigravity", executionMode: "acp-managed" },
      async () => ({ status: "accepted" }),
      undefined,
      undefined,
      { attachments: true },
    );
    const previous = host.view.result.current.live!;
    const refusal = {
      status: "unsupported",
      reason: "session-read-only",
      revision: 0,
      sendEnabled: false,
    } as const;
    const { canSend, captureControlEvidence } = host.view.result.current;
    expect(canSend).toBe(true);
    const originalPermit = captureControlEvidence();
    expect(originalPermit({ send: true })).toBe(true);
    const history = host.holdNextRead("events");
    const live = host.holdNextRead("live", { ...previous, ...refusal });
    let refresh!: Promise<void>;
    try {
      await act(async () => {
        refresh = host.view.result.current.refresh(false, true);
        await Promise.all([history.entered, live.entered]);
      });
      if (order === "history first") await act(async () => history.release());
      else {
        await act(async () => live.release());
        expect(host.view.result.current.live).toMatchObject({ revision: previous.revision });
        expect(originalPermit({ send: true })).toBe(false);
        if (order === "newer denial before publication") {
          await act(async () =>
            host.publishSnapshot({ ...refusal, reason: "open-in-original-client" }),
          );
          expect(host.view.result.current.live?.reason).toBe("open-in-original-client");
        }
      }
    } finally {
      await act(async () => {
        live.release();
        history.release();
        await refresh;
      });
    }
    expect(host.view.result.current.live).toMatchObject({
      ...refusal,
      reason:
        order === "newer denial before publication" ? "open-in-original-client" : refusal.reason,
    });
    expect(host.view.result.current.canSend).toBe(false);
    await act(host.sendRecovery);
    expect(host.writes).toHaveLength(0);
    expect(host.view.result.current.message).toBe(draft);
  },
);

it("keeps send available while the foreground catalog is slow and has not refused", async () => {
  const host = await open(displayOnlyCodex, async () => ({ status: "accepted" }));
  const catalog = host.holdNextRead("catalog");
  try {
    await act(async () => {
      host.refocus();
      await catalog.entered;
    });
    await act(host.sendRecovery);
    expect(host.writes).toEqual([expect.objectContaining({ text: draft })]);
  } finally {
    await act(async () => catalog.release());
  }
});

it.each(["operation_busy", "queue-full"] as const)(
  "stops retaining the send permit on the first foreground catalog %s before backoff ends",
  async (code) => {
    const host = await open(displayOnlyCodex, async () => ({ status: "accepted" }));
    const first = host.holdNextRead("catalog");
    await act(async () => {
      host.refocus();
      await first.entered;
    });
    const retry = host.holdNextRead("catalog");
    try {
      await act(async () => {
        first.fail(new ApiError(409, code));
        await retry.entered;
      });
      await act(host.sendRecovery);
      expect(host.writes).toHaveLength(0);
      expect(host.view.result.current.message).toBe(draft);
      const ready = host.nextSendReady();
      await act(async () => retry.release());
      await ready;
      expect(host.view.result.current.canSend).toBe(true);
      await act(host.sendRecovery);
      expect(host.writes).toHaveLength(1);
    } finally {
      await act(async () => retry.release());
    }
  },
);

it("does not reuse the original workspace permit across a complete catalog gap and reappearance", async () => {
  const host = await open(
    displayOnlyCodex,
    async () => ({ status: "accepted" }),
    undefined,
    undefined,
    {
      observeCatalog: true,
    },
  );
  act(() => {
    host.setCatalogWorkspace(undefined);
    host.publishCatalog();
  });
  expect(host.view.result.current.sessions).toEqual([]);
  expect(host.view.result.current.selected).toBe("session");
  host.setCatalogWorkspace("second");
  const live = host.holdNextRead("live");
  const history = host.holdNextRead("events");
  try {
    await act(async () => {
      host.refocus();
      await Promise.all([live.entered, history.entered]);
    });
    expect(host.view.result.current.sessions[0]?.workspace_id).toBe("second");
    await act(host.sendRecovery);
    expect(host.writes).toHaveLength(0);
    expect(host.view.result.current.message).toBe(draft);
    expect(host.sessionSubscriptions).toBeGreaterThan(1);
  } finally {
    await act(async () => {
      live.release();
      history.release();
    });
  }
});

it("restores admission automatically after an observed catalog workspace change", async () => {
  const host = await open(
    { ...displayOnlyCodex, workspaceId: "workspace" },
    async () => ({
      status: "accepted",
    }),
    undefined,
    undefined,
    { observeCatalog: true },
  );
  const revision = host.view.result.current.live!.revision + 1;
  const ready = host.nextSendReady({ workspaceId: "second", revision });
  await act(async () => {
    host.setCatalogWorkspace("second");
    host.setHostLive({ workspaceId: "second", revision });
    host.publishCatalog();
  });
  expect(host.sessionSubscriptions).toBe(2);
  await ready;
  expect(host.view.result.current.canSend).toBe(true);
  await act(host.sendRecovery);
  expect(host.writes).toEqual([expect.objectContaining({ expectedRevision: revision })]);
});

it.each([
  { entry: "explicit workspace", workspaceId: "workspace" },
  { entry: "omitted workspace", workspaceId: undefined },
])(
  "discards an old complete live frame between catalog adoption and stream cleanup ($entry)",
  async ({ workspaceId }) => {
    const host = await open(
      { ...displayOnlyCodex, workspaceId },
      async () => ({
        status: "accepted",
      }),
      undefined,
      undefined,
      { observeCatalog: true },
    );
    const previous = host.view.result.current.live!;
    expect(previous.workspaceId).toBe(workspaceId);
    const oldStream = host.captureLiveFrame();
    const releaseSnapshot = host.holdNextSnapshot();
    const live = host.holdNextRead("live");
    try {
      act(() => {
        host.setCatalogWorkspace("second");
        host.publishCatalog();
        oldStream({ revision: previous.revision + 31 });
      });
      expect(host.sessionSubscriptions).toBe(2);
      expect(host.view.result.current.live?.revision).toBe(previous.revision);
      expect(host.view.result.current.canSend).toBe(false);
      await act(host.sendRecovery);
      expect(host.writes).toHaveLength(0);
      expect(host.view.result.current.message).toBe(draft);
    } finally {
      await act(async () => {
        live.release();
        releaseSnapshot();
      });
    }
  },
);

it("carries the clicked Claude runtime boot through desktop IPC without a queue scope", async () => {
  const scenario = desktopScenarios.find(
    (item) => item.executionMode === "claude-managed" && item.hostSendAdmissionVersion === 1,
  )!;
  const host = await open(scenario, async () => ({ status: "accepted" }));
  act(() => {
    host.publishLive({ status: "running", queueAppendScope: null });
  });
  await act(async () => {
    await host.view.result.current.runSessionAction("queue-add", { text: draft });
  });
  expect(host.queueAppends).toEqual([
    expect.objectContaining({
      operation: "queue-add",
      expectedRevision: scenario.shown.revision,
      desktopQueueRuntimeBootId: "runtime",
      bootId: "host",
    }),
  ]);
  expect(host.queueAppends[0]).not.toHaveProperty("expectedQueueAppendScope");
});

it.each(desktopScenarios)("uses the expected client path for $id", async (scenario) => {
  const { expected, shown } = scenario;
  let nativeInputs = 0;
  const host = await open(scenario, async () => {
    if (expected.outcome === "not-dispatched")
      throw new ApiError(409, "stale_state", "not-dispatched", expected.reason ?? undefined);
    nativeInputs++;
    return { status: "accepted" };
  });
  await act(async () => host.send());

  expect(nativeInputs).toBe(expected.nativeInputs);
  expect(host.view.result.current.message).toBe(expected.keepDraft ? draft : "");
  if (expected.keepDraft) expect(host.view.result.current.notice).toBe("notDispatched");
  if (expected.canBlockBeforeHost) {
    expect(host.calls[0]).not.toBe("send");
    expect(host.writes).toHaveLength(shown.transcriptTurn ? 0 : 1);
    return;
  }
  expect(host.calls[0]).toBe("send");
  expect(host.writes).toHaveLength(1 + expected.automaticRetries);
  for (const write of host.writes)
    expect(write).toMatchObject({
      expectedRevision: shown.revision,
      text: draft,
      attachmentIds: [attachment],
    });
  expect(new Set(host.writes.map(({ requestId }) => requestId)).size).toBe(host.writes.length);
});

const nextRevision = desktopScenarios.find(({ id }) => id === "W2-own-settings-v1-desktop")!;

const recoveryProviders = [
  { agent: "claude-code", executionMode: "claude-managed" },
  { agent: "codex", executionMode: "codex-managed" },
  { agent: "deepseek-harness", executionMode: "dsh-follower" },
  { agent: "devin", executionMode: "devin-print" },
  { agent: "antigravity", executionMode: "acp-managed" },
] as const;

it.each(
  recoveryProviders.flatMap((provider) =>
    (["report started", "other device sent", "idle again", "revoked", "unknown"] as const).map(
      (state) => ({ ...provider, state }),
    ),
  ),
)("keeps a $agent send at one submission when $state", async ({ agent, executionMode, state }) => {
  const first = deferred<Accepted>();
  const entered = deferred<void>();
  const revision = nextRevision.shown.revision;
  const host = await open(
    { ...nextRevision, agent, executionMode, hostSendAdmissionVersion: null },
    (attempt) => {
      if (attempt === 1) {
        entered.resolve();
        return first.promise;
      }
      return Promise.resolve({ status: "accepted" });
    },
    undefined,
    undefined,
    {},
  );
  let send!: ReturnType<typeof host.sendRecovery>;
  await act(async () => {
    send = host.sendRecovery();
    await entered.promise;
  });
  const running = state !== "idle again";
  host.setHostLive({
    revision: revision + 2,
    status: running ? "running" : "idle",
    turnId: running ? (state === "report started" ? "report-turn" : "other-turn") : undefined,
    sendEnabled: !running,
  });
  if (state === "revoked") host.revokeSend();
  await act(async () => {
    first.reject(
      new ApiError(409, "stale_state", state === "unknown" ? "unknown" : "not-dispatched"),
    );
    await send;
  });
  expect(host.writes).toHaveLength(1);
  expect(host.queueAppends).toHaveLength(0);
  if (state === "unknown") {
    expect(readPending(pendingScope("", device))).toMatchObject([
      { requestId: host.writes[0]!.requestId, kind: "send" },
    ]);
  } else {
    expect(readPending(pendingScope("", device))).toEqual([]);
    expect(host.view.result.current.message).toBe(draft);
    expect(host.view.result.current.notice).toBe("notDispatched");
  }
});

it.each([
  { provider: recoveryProviders[0], state: "not-dispatched", input: "full" },
  { provider: recoveryProviders[1], state: "unknown", input: "full" },
  { provider: recoveryProviders[2], state: "not-dispatched", input: "full" },
  { provider: recoveryProviders[3], state: "not-dispatched", input: "legacy ACP" },
  { provider: recoveryProviders[4], state: "not-dispatched", input: "legacy ACP" },
  { provider: recoveryProviders[3], state: "not-dispatched", input: "ACP image capability" },
])(
  "keeps the complete $input input for $provider.agent ($state)",
  async ({ provider, state, input }) => {
    const first = deferred<Accepted>();
    const entered = deferred<void>();
    const revision = nextRevision.shown.revision;
    const scope = pendingScope("", device);
    const host = await open(
      { ...nextRevision, ...provider, hostSendAdmissionVersion: null },
      () => {
        entered.resolve();
        return first.promise;
      },
      undefined,
      undefined,
      {
        attachments: true,
        ...(input === "ACP image capability" && { queueKinds: { image: true, files: false } }),
      },
    );
    if (input === "full") act(() => host.view.result.current.setHistoryReferences([quote]));
    let send!: ReturnType<typeof host.sendRecovery>;
    await act(async () => {
      send = host.sendRecovery();
      await entered.promise;
    });
    host.setHostLive({
      revision: revision + 1,
      status: "running",
      turnId: "report-turn",
      sendEnabled: false,
    });
    await act(async () => {
      first.reject(
        new ApiError(409, "stale_state", state === "unknown" ? "unknown" : "not-dispatched"),
      );
      await send;
    });
    expect(host.writes).toHaveLength(1);
    expect(host.queueAppends).toHaveLength(0);
    expect(host.writes[0]).toMatchObject({
      text: draft,
      attachmentIds: [attachment],
      ...(input === "full" && { historyReferences: [quote.reference] }),
    });
    if (state === "unknown") {
      expect(readPending(scope)).toEqual([
        expect.objectContaining({
          kind: "send",
          requestId: host.writes[0]!.requestId,
        }),
      ]);
    } else {
      expect(readPending(scope)).toEqual([]);
      expect(host.view.result.current.message).toBe(draft);
      expect(host.view.result.current.notice).toBe("notDispatched");
    }
  },
);

it("rules a binding-mismatched Antigravity stale_state as unknown outcome before structured send recovery", async () => {
  const first = deferred<Accepted>();
  const entered = deferred<void>();
  const revision = nextRevision.shown.revision;
  const scope = pendingScope("", device);
  const host = await open(
    { ...nextRevision, ...recoveryProviders[4], hostSendAdmissionVersion: null },
    () => {
      entered.resolve();
      return first.promise;
    },
    undefined,
    undefined,
    { attachments: true },
  );
  let send!: ReturnType<typeof host.sendRecovery>;
  await act(async () => {
    send = host.sendRecovery();
    await entered.promise;
  });
  host.setHostLive({
    revision: revision + 1,
    status: "running",
    turnId: "report-turn",
    sendEnabled: false,
  });
  const mismatched = new ApiError(409, "stale_state", "not-dispatched");
  mismatched.controlBinding = { workspaceId: "different-workspace" };
  await act(async () => {
    first.reject(mismatched);
    await send;
  });
  expect(host.writes).toHaveLength(1);
  expect(host.queueAppends).toHaveLength(0);
  expect(host.calls).not.toContain("managed/queue");
  expect(host.view.result.current.notice).toBe("uncertain");
  expect(host.view.result.current.noticeReason).toBeUndefined();
  expect(readPending(scope)).toEqual([
    expect.objectContaining({
      kind: "send",
      requestId: host.writes[0]!.requestId,
    }),
  ]);
});

it.each([
  { state: "ended", supported: true, refusal: false, sends: 1, steers: 0 },
  { state: "running", supported: true, refusal: false, sends: 0, steers: 1 },
  {
    state: "ended after another device wrote",
    supported: true,
    refusal: true,
    sends: 1,
    steers: 0,
  },
  { state: "ended on a legacy snapshot", supported: false, refusal: false, sends: 0, steers: 0 },
  { state: "running when dispatched", supported: true, refusal: true, sends: 0, steers: 1 },
])(
  "steers or sends exactly once when the turn is $state",
  async ({ state, supported, refusal, sends, steers }) => {
    const revision = nextRevision.shown.revision;
    const interveningInputRevision = refusal && sends ? revision + 1 : undefined;
    const host = await open(
      { ...nextRevision, liveSendAdmissionVersion: supported ? 1 : null },
      async (_attempt, expectedRevision) => {
        expect(expectedRevision).toBe(revision);
        expect(readPending(pendingScope("", device)).map(({ kind }) => kind)).toEqual(["send"]);
        if (interveningInputRevision !== undefined && expectedRevision < interveningInputRevision)
          throw new ApiError(409, "stale_state", "not-dispatched", "stale-Claude-revision");
        return { status: "accepted" };
      },
      undefined,
      async () => {
        if (refusal) {
          // The next read sees the end of the turn before any new stream frame arrives.
          host.setHostLive({ status: "idle", revision: revision + 1, sendEnabled: true });
          throw new ApiError(409, "stale_state", "not-dispatched");
        }
        return { status: "accepted" };
      },
    );
    await act(async () => {
      host.view.result.current.setHistoryReferences([quote]);
      host.publishLive({ status: "running", turnId: "turn-shown", sendEnabled: false });
    });
    await waitFor(() =>
      expect(host.view.result.current.capabilities?.features.steer?.available).toBe(true),
    );
    const check = host.holdCapabilityCheck();
    let submission!: ReturnType<typeof host.steer>;
    await act(async () => {
      submission = host.steer();
      await check.entered;
    });
    if (state.startsWith("ended"))
      await act(async () =>
        host.publishLive({
          status: "idle",
          revision: (interveningInputRevision ?? revision) + 1,
          sendEnabled: true,
        }),
      );
    await act(async () => {
      check.release();
      await submission;
    });
    expect(host.writes).toHaveLength(sends);
    expect(host.steers).toHaveLength(steers);
    if (sends)
      expect(host.writes[0]).toMatchObject({
        expectedRevision: revision,
        text: draft,
        attachmentIds: [attachment],
        historyReferences: [quote.reference],
        resourceIds: ["workspace-file"],
      });
    if (steers)
      expect(host.steers[0]).toMatchObject({
        expectedRevision: revision,
        text: draft,
        turnId: "turn-shown",
      });
    if (!supported || (refusal && steers)) {
      expect(host.view.result.current.actionUnavailableReason).toBe("steer-turn-ended");
      expect(host.view.result.current.canRetryNotDispatchedAction).toBe(false);
    }
    expect(host.view.result.current.message).toBe(refusal || !supported ? draft : "");
    expect(host.view.result.current.historyReferences).toEqual(
      refusal || !supported ? [quote] : [],
    );
    expect(readPending(pendingScope("", device))).toEqual([]);
  },
);

it.each(["accepted", "refused"] as const)(
  "anchors the %s converted send after the reply published during preflight",
  async (outcome) => {
    const revision = nextRevision.shown.revision;
    const response = deferred<Accepted>();
    const host = await open(nextRevision, () => response.promise);
    const reply = (id: string, content: string): ConversationEvent => ({
      id,
      content,
      kind: "agent-message",
      attachment_count: 0,
      truncated: false,
    });
    await act(async () => {
      host.publishItem(reply("earlier-reply", "Working on it"));
      host.publishLive({ status: "running", turnId: "turn-shown", sendEnabled: false });
    });
    await waitFor(() =>
      expect(host.view.result.current.capabilities?.features.steer?.available).toBe(true),
    );
    const check = host.holdCapabilityCheck();
    let submission!: ReturnType<typeof host.steer>;
    await act(async () => {
      submission = host.steer();
      await check.entered;
    });
    await act(async () => {
      host.publishItem(reply("final-reply", "The last turn is complete"));
      host.publishLive({ status: "idle", revision: revision + 1, sendEnabled: true });
    });
    expect(host.view.result.current.page?.events.at(-1)?.id).toBe("final-reply");
    await act(async () => check.release());
    expect(host.writes).toMatchObject([{ expectedRevision: revision }]);
    expect(host.steers).toHaveLength(0);
    expect(host.view.result.current.pendingMessagePreviews).toMatchObject([
      { text: draft, afterEventId: "final-reply", sending: true },
    ]);
    if (outcome === "refused") {
      act(() => host.view.result.current.setMessage("A separate draft"));
      response.reject(new ApiError(409, "stale_state", "not-dispatched", "turn-interleaved"));
    } else response.resolve({ status: "accepted" });
    await act(async () => submission);
    if (outcome === "refused") {
      expect(host.view.result.current.message).toBe("A separate draft");
      expect(host.view.result.current.pendingMessagePreviews).toMatchObject([
        { text: draft, afterEventId: "final-reply", recover: expect.any(Function) },
      ]);
    }
  },
);

it("uses legacy preflight when access advertises admission but the snapshot omits it", async () => {
  const revision = nextRevision.shown.revision + 1;
  const host = await open(
    {
      ...nextRevision,
      liveSendAdmissionVersion: null,
      timeline: [{ revision, atMs: 0, status: "idle" }],
    },
    async (_attempt, expectedRevision) => {
      if (expectedRevision !== revision) throw new ApiError(409, "stale_state", "not-dispatched");
      return { status: "accepted" };
    },
  );

  await act(async () => host.send());

  expect(host.calls.slice(0, 3)).toEqual(["managed/capabilities", "live", "send"]);
  expect(host.writes).toMatchObject([{ expectedRevision: revision }]);
  expect(host.view.result.current.message).toBe("");
  expect(host.view.result.current.notice).not.toBe("notDispatched");
});

it("holds a v1 send until this session's unknown settings write is settled", async () => {
  const host = await open(nextRevision, async () => ({ status: "accepted" }));
  const scope = pendingScope("", device);
  const waiting = {
    requestId: crypto.randomUUID(),
    sessionId: "session",
    kind: "settings",
  } as const;
  act(() => {
    rememberPending(scope, { ...waiting, sessionId: "other", requestId: crypto.randomUUID() });
    rememberPending(scope, waiting);
  });

  expect(host.view.result.current.canSend).toBe(false);
  await act(async () => host.send());
  expect(host.writes).toHaveLength(0);
  expect(host.view.result.current.message).toBe(draft);

  act(() => forgetPending(scope, waiting.requestId));
  expect(host.view.result.current.canSend).toBe(true);
  await act(async () => host.send());
  expect(host.writes).toHaveLength(1);
});

it("stops the verified Codex turn while the history refresh fails, once per turn", async () => {
  const host = await open(displayOnlyCodex, async () => ({ status: "accepted" }));
  const revision = displayOnlyCodex.shown.revision + 1;
  act(() =>
    host.publishLive({
      status: "running",
      revision,
      turnId: "current-turn",
      stopEnabled: true,
      sendEnabled: false,
    }),
  );
  expect(host.view.result.current.canStop).toBe(true);
  const history = host.holdNextRead("events");
  const refreshing = act(async () => {
    const refresh = host.view.result.current.refresh();
    await history.entered;
    history.fail(new ApiError(500, "history-read-failed"));
    await refresh;
  });
  await refreshing;
  expect(host.view.result.current.controlReady).toBe(false);
  expect(host.view.result.current.canSend).toBe(false);
  expect(host.view.result.current.canStop).toBe(true);
  await act(async () => host.view.result.current.control("stop"));
  expect(host.stops).toMatchObject([{ turnId: "current-turn", expectedRevision: revision }]);
  await act(async () => host.view.result.current.control("stop"));
  expect(host.stops).toHaveLength(1);
});

it("keeps the same accepted stop disabled through a later snapshot and enables the next turn", async () => {
  const host = await open(displayOnlyCodex, async () => ({ status: "accepted" }));
  const revision = displayOnlyCodex.shown.revision + 1;
  await act(async () =>
    host.publishSnapshot({
      status: "running",
      revision,
      turnId: "alpha",
      stopEnabled: true,
      sendEnabled: false,
    }),
  );
  expect(host.view.result.current.canStop).toBe(true);
  await act(async () => host.view.result.current.control("stop"));
  await act(async () => host.publishSnapshot({ revision: revision + 1 }));
  expect(host.view.result.current.stopVisible).toBe(true);
  expect(host.view.result.current.canStop).toBe(false);
  await act(async () => host.view.result.current.control("stop"));
  expect(host.stops.map(({ turnId }) => turnId)).toEqual(["alpha"]);
  await act(async () => host.publishSnapshot({ revision: revision + 2, turnId: "beta" }));
  expect(host.view.result.current.canStop).toBe(true);
  await act(async () => host.view.result.current.control("stop"));
  expect(host.stops.map(({ turnId }) => turnId)).toEqual(["alpha", "beta"]);
});

it.each([
  ["explicit invalidation", false],
  ["explicit invalidation", true],
  ["replacement turn", false],
  ["replacement turn", true],
] as const)(
  "requires a fresh follower stop capability after %s (available: %s)",
  async (change, available) => {
    const host = await open(
      { ...displayOnlyCodex, agent: "claude-code", executionMode: "claude-follower" },
      async () => ({ status: "accepted" }),
    );
    const revision = displayOnlyCodex.shown.revision + 1;
    await act(async () =>
      host.publishSnapshot({
        status: "running",
        revision,
        turnId: "alpha",
        stopEnabled: true,
        sendEnabled: false,
      }),
    );
    expect(host.view.result.current.canStop).toBe(true);
    const beforeInvalidation = host.view.result.current.control;
    const check = host.holdCapabilityCheck();
    try {
      const turn = change === "replacement turn" ? "beta" : "alpha";
      await act(async () => {
        if (turn === "alpha") {
          host.invalidateCapabilities();
          // A still-mounted handler can run before React publishes the new capability state.
          await beforeInvalidation("stop");
        } else host.publishSnapshot({ revision: revision + 1, turnId: turn });
      });
      await check.entered;
      expect(host.view.result.current.stopVisible).toBe(true);
      expect(host.view.result.current.canStop).toBe(false);
      await act(async () => host.view.result.current.control("stop"));
      expect(host.stops).toEqual([]);

      host.setStopCapability(available);
      await act(async () => check.release());
      expect(host.view.result.current.canStop).toBe(available);
      expect(host.view.result.current.stopVisible).toBe(available);
      await act(async () => host.view.result.current.control("stop"));
      expect(host.stops.map(({ turnId }) => turnId)).toEqual(available ? [turn] : []);
    } finally {
      check.release();
    }
  },
);

it("rejects a stale stop click without stopping the replacement turn", async () => {
  const host = await open(displayOnlyCodex, async () => ({ status: "accepted" }));
  const revision = displayOnlyCodex.shown.revision + 1;
  act(() =>
    host.publishLive({
      status: "running",
      revision,
      turnId: "original-turn",
      stopEnabled: true,
      sendEnabled: false,
    }),
  );
  expect(host.view.result.current.canStop).toBe(true);
  const stale = host.view.result.current.control;
  act(() => host.publishLive({ revision: revision + 1, turnId: "replacement-turn" }));
  await act(async () => stale("stop"));
  expect(host.stops).toHaveLength(0);
  expect(host.view.result.current.notice).toBe("notDispatched");
  await act(async () => host.view.result.current.control("stop"));
  expect(host.stops).toMatchObject([
    { turnId: "replacement-turn", expectedRevision: revision + 1 },
  ]);
});

it("withdraws stop at control invalidation before the live lookup returns", async () => {
  const host = await open(displayOnlyCodex, async () => ({ status: "accepted" }));
  const revision = displayOnlyCodex.shown.revision + 1;
  act(() =>
    host.publishLive({
      status: "running",
      revision,
      turnId: "original-turn",
      stopEnabled: true,
      sendEnabled: false,
    }),
  );
  expect(host.view.result.current.canStop).toBe(true);
  const stale = host.view.result.current.control;
  const reading = host.holdNextRead("live");
  act(() => host.notifyControl());
  await reading.entered;
  await act(async () => stale("stop"));
  expect(host.stops).toHaveLength(0);
  act(() => host.setHostLive({ stopEnabled: false, revision: revision + 1 }));
  await act(async () => reading.release());
  expect(host.view.result.current.canStop).toBe(false);
});

it.each([
  { phase: "first attempt", retry: false, stopFirst: true },
  { phase: "retry", retry: true, stopFirst: false },
])(
  "can stop during the $phase without unlocking another send or a duplicate stop",
  async ({ retry, stopFirst }) => {
    const first = deferred<Accepted>();
    const second = deferred<Accepted>();
    const stopped = deferred<Accepted>();
    const host = await open(
      nextRevision,
      (attempt) => (attempt === 1 ? first.promise : second.promise),
      () => stopped.promise,
    );
    let sending!: ReturnType<typeof host.send>;
    act(() => {
      sending = host.send();
    });
    if (retry) {
      await act(async () => {
        first.reject(
          new ApiError(409, "stale_state", "not-dispatched", "send-admission-unsettled"),
        );
      });
      expect(host.writes).toHaveLength(2);
    }
    const sendingResponse = retry ? second : first;
    const revision = nextRevision.shown.revision + 1;
    act(() =>
      host.publishLive({
        status: "running",
        revision,
        turnId: "running-turn",
        stopEnabled: true,
        sendEnabled: false,
      }),
    );
    expect(host.view.result.current.canStop).toBe(true);

    let stopping!: ReturnType<typeof host.view.result.current.control>;
    act(() => {
      stopping = host.view.result.current.control("stop");
    });
    expect(host.view.result.current.canStop).toBe(false);
    expect(host.stops).toMatchObject([{ expectedRevision: revision, turnId: "running-turn" }]);
    await act(async () => {
      await host.view.result.current.control("stop");
      await host.send();
    });
    expect(host.stops).toHaveLength(1);
    expect(host.writes).toHaveLength(retry ? 2 : 1);

    await act(async () => {
      if (stopFirst) {
        stopped.resolve({ status: "accepted" });
        await stopping;
      } else {
        sendingResponse.resolve({ status: "accepted" });
        await sending;
      }
    });
    expect(host.view.result.current.busy).toBe(true);
    if (stopFirst) {
      expect(host.view.result.current.pendingMessagePreviews).toMatchObject([{ sending: true }]);
    }
    await act(async () => {
      if (stopFirst) sendingResponse.resolve({ status: "accepted" });
      else stopped.resolve({ status: "accepted" });
      await Promise.all([sending, stopping]);
    });
    expect(host.view.result.current.busy).toBe(false);
  },
);
it("keeps the original draft if the send refresh still shows a running turn", async () => {
  const host = await open(
    {
      ...nextRevision,
      timeline: [
        { revision: nextRevision.shown.revision, atMs: 0 },
        { revision: nextRevision.shown.revision + 1, atMs: 4_000, status: "running" },
      ],
    },
    async () => {
      throw new ApiError(409, "stale_state", "not-dispatched", "send-admission-unsettled");
    },
  );

  await act(async () => host.send());

  expect(host.calls.slice(0, 3)).toEqual(["send", "access", "live"]);
  expect(host.writes).toHaveLength(1);
  expect(host.view.result.current.message).toBe(draft);
  expect(host.view.result.current.notice).toBe("notDispatched");
  expect(readPending(pendingScope("", device))).toEqual([]);
});

it.each([null, 1])(
  "leaves a pending control read out of v1 send admission (%s)",
  async (version) => {
    const response = deferred<Accepted>();
    const host = await open(
      { ...nextRevision, hostSendAdmissionVersion: version },
      () => response.promise,
    );
    let finishRead!: () => void;
    act(() => {
      finishRead = host.startControlRead();
    });
    expect(host.view.result.current.controlReady).toBe(false);
    expect(host.view.result.current.canSend).toBe(version === 1);

    let operation: ReturnType<typeof host.send>;
    act(() => {
      operation = host.send();
    });
    expect(host.calls).toEqual(version === 1 ? ["send"] : []);
    await act(async () => {
      finishRead();
      response.resolve({ status: "accepted" });
      await operation!;
    });
    expect(host.view.result.current.message).toBe(version === 1 ? "" : draft);
  },
);

it.each(["not-dispatched", "unknown", undefined] as const)(
  "only retries an unsettled send with an explicit refusal (%s)",
  async (stage) => {
    const first = deferred<Accepted>();
    const second = deferred<Accepted>();
    const host = await open({ ...nextRevision, hostSendAdmissionVersion: 2 }, (attempt) =>
      attempt === 1 ? first.promise : second.promise,
    );
    let operation: ReturnType<typeof host.send>;
    act(() => {
      operation = host.send();
    });
    expect(host.calls).toEqual(["send"]);
    const [original] = host.writes;
    expect(host.view.result.current.pendingMessagePreviews).toMatchObject([
      { requestId: original!.requestId, sending: true },
    ]);
    await act(async () => {
      first.reject(new ApiError(409, "stale_state", stage, "send-admission-unsettled"));
    });
    if (stage === "not-dispatched") {
      expect(host.calls.slice(0, 4)).toEqual(["send", "access", "live", "send"]);
      const retried = host.writes[1]!;
      expect(retried.requestId).not.toBe(original!.requestId);
      expect(retried).toEqual({ ...original, requestId: retried.requestId });
      expect(host.view.result.current.pendingMessagePreviews).toMatchObject([
        { requestId: retried.requestId, presentationId: original!.requestId, sending: true },
      ]);
      second.resolve({ status: "accepted" });
    }
    await act(async () => operation!);
    expect(host.writes).toHaveLength(stage === "not-dispatched" ? 2 : 1);
    expect(readPending(pendingScope("", device))).toEqual(
      stage === "not-dispatched"
        ? []
        : [expect.objectContaining({ requestId: original!.requestId, kind: "send" })],
    );
    if (stage !== "not-dispatched") {
      expect(host.calls.filter((call) => call.startsWith("requests/"))).toEqual([
        `requests/${original!.requestId}`,
      ]);
      const next = "A separate follow-up";
      act(() => host.view.result.current.setMessage(next));
      expect(host.view.result.current.canSend).toBe(true);
      second.resolve({ status: "accepted" });
      await act(async () => host.send());
      expect(host.writes).toHaveLength(2);
      expect(host.writes[1]).toMatchObject({ text: next });
      expect(host.writes[1]?.requestId).not.toBe(original!.requestId);
      expect(readPending(pendingScope("", device))).toMatchObject([
        { requestId: original!.requestId },
      ]);
    }
  },
);
