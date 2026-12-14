// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forgetPending, pendingScope, readPending, rememberPending } from "@agentkib/session-ui";
import {
  ApiError,
  WebClient,
  type Access,
  type ConversationClientBridge,
  type ConversationEvent,
  type Live,
  type ResolvedHistoryReference,
} from "@agentkib/web-client";
import type { RemoteErrorCode } from "@agentkib/runtime-protocol";
import { deferred } from "@/test/deferred";
import admissionScenarios from "../../../../../packages/runtime-protocol/test/fixtures/send-admission-scenarios.json";
import { useSessionController } from "./conversation/desktop-session-controller";

type Scenario = {
  id: string;
  agent: string;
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

type Accepted =
  | { status: "accepted" }
  | {
      accepted: true;
      controlOutcome: "accepted";
      completed: false;
      status?: "queued";
      nativeMessageId?: string | null;
      requestId: string;
      sessionId: string;
      runtimeBootId: string;
    };

async function open(
  scenario: Scenario,
  respondToSend: (attempt: number, expectedRevision: number) => Promise<Accepted>,
  respondToStop = async (): Promise<Accepted> => ({ status: "accepted" }),
  respondToSteer = async (): Promise<Accepted> => ({ status: "accepted" }),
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
      accessMode: "full",
    },
  };
  const shownLive: Live = {
    sessionId: "session",
    executionMode: scenario.executionMode,
    status: "idle",
    approvals: [],
    revision: shown.revision,
    sendAdmissionVersion: liveSendAdmissionVersion ?? undefined,
    sendEnabled: true,
    transcriptTurnId: shown.transcriptTurn,
    ...(hostSendAdmissionVersion && { runtimeBootId: "runtime" }),
  };
  let observedLive = shownLive;
  let now = 0;
  let sending = false;
  let holdLive: Promise<void> | undefined;
  let holdCapabilities: (() => Promise<void>) | undefined;
  let notifyControl: (() => void) | undefined;
  let emitLive: ((patch: Partial<Live>) => void) | undefined;
  let emitItem: ((item: ConversationEvent) => void) | undefined;
  const events: ConversationEvent[] = [];
  const calls: string[] = [];
  const writes: {
    requestId: string;
    expectedRevision: number;
    text: string;
    attachmentIds: string[];
  }[] = [];
  const stops: { turnId: string; expectedRevision: number }[] = [];
  const steers: { turnId: string; expectedRevision: number; text: string }[] = [];
  const queueAppends: unknown[] = [];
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
        return respond(await result);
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
        return respond({ accepted: true });
      }
      if (operation === "access") return respond(access);
      if (operation === "live") {
        const held = holdLive;
        holdLive = undefined;
        if (held) await held;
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
      if (operation === "catalog")
        return respond({
          indexEnabled: true,
          sessions: [
            {
              id: shownLive.sessionId,
              agent: scenario.agent,
              availability: "readable",
              workspace_id: "workspace",
              archived: false,
              sidechain: false,
            },
          ],
        });
      if (operation === "events") return respond({ events: [...events], warnings: [] });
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
            stop: { available: true },
            attachments: { available: true },
            context: { available: true },
            steer: { available: observedLive.status === "running" },
            "queue-add": { available: true },
          },
        });
      }
      if (operation.startsWith("requests/")) return respond({ found: false });
      return respond({ available: false });
    },
    stream(id, handlers) {
      let closed = false;
      if (id) {
        let seq = 0;
        notifyControl = () => handlers.event("control-changed", JSON.stringify({ sessionId: id }));
        const emit = (type: "state" | "item-upsert", payload: Partial<Live> | ConversationEvent) =>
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
        emitLive = (patch) => {
          observedLive = { ...observedLive, ...patch };
          emit("state", patch);
        };
        emitItem = (item) => {
          events.push(item);
          emit("item-upsert", item);
        };
      }
      queueMicrotask(() => {
        if (closed) return;
        handlers.open();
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
              payload: { live: shownLive },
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
  const view = renderHook(() => useSessionController({ client, embedded: true }));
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
  return {
    setHostLive(patch: Partial<Live>) {
      observedLive = { ...observedLive, ...patch };
    },
    publishItem: (item: ConversationEvent) => emitItem!(item),
    calls,
    writes,
    stops,
    steers,
    queueAppends,
    view,
    send,
    holdSteerCheck() {
      const entered = deferred<void>();
      const leave = deferred<void>();
      holdCapabilities = () => {
        entered.resolve();
        return leave.promise;
      };
      return { entered: entered.promise, release: leave.resolve };
    },
    steer(turnId = "turn-shown") {
      return view.result.current.runSessionAction(
        "steer",
        {
          text: draft,
          turnId,
          attachmentIds: [attachment],
          historyReferences: [quote.reference],
          resourceIds: ["workspace-file"],
        },
        { historyReferences: [quote], resourceSelections: [Symbol("selected file")] },
      );
    },
    publishLive: (patch: Partial<Live>) => emitLive!(patch),
    holdNextLiveRead() {
      const gate = deferred<void>();
      holdLive = gate.promise;
      return gate.resolve;
    },
    startControlRead() {
      const gate = deferred<void>();
      holdLive = gate.promise;
      notifyControl!();
      return gate.resolve;
    },
  };
}

const desktopScenarios = scenarios.filter(({ client }) => client === "desktop");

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

function managedAck(requestId: string) {
  return {
    accepted: true,
    completed: false,
    controlOutcome: "accepted",
    requestId,
    sessionId: "session",
    runtimeBootId: "runtime",
  } as const;
}

function runningTurn(turnId: string): Partial<Live> {
  return {
    status: "running",
    turnId,
    revision: nextRevision.shown.revision + 1,
    sendEnabled: false,
    stopEnabled: true,
  };
}

it.each(["running", "idle", "refused"] as const)(
  "offers the current Claude follow-up after the first reply even when a live read stalls (%s)",
  async (phase) => {
    const nativeInputs: string[] = [];
    const firstAck = deferred<Accepted>();
    const host = await open(
      nextRevision,
      async (attempt) => {
        if (attempt > 1 && phase === "refused")
          throw new ApiError(409, "operation_busy", "not-dispatched");
        nativeInputs.push(host.writes[attempt - 1]!.text);
        return attempt === 1 ? firstAck.promise : { status: "accepted" };
      },
      undefined,
      async () => {
        nativeInputs.push(host.steers.at(-1)!.text);
        return { status: "accepted" };
      },
    );
    const releaseRead = host.holdNextLiveRead();
    try {
      act(() => host.view.result.current.setMessage("First turn"));
      await act(async () => {
        const first = host.send();
        expect(host.writes).toHaveLength(1);
        firstAck.resolve(managedAck(host.writes[0]!.requestId));
        await first;
      });
      expect(host.calls).toContain("live");
      expect(host.view.result.current.controlReady).toBe(false);
      // The managed runner opens the turn with the send request UUID.
      const turnId = host.writes[0]!.requestId;
      await act(async () => {
        host.publishLive(runningTurn(turnId));
      });
      expect(host.view.result.current.capabilities?.features.steer?.available).toBe(true);
      act(() => {
        host.view.result.current.setMessage(draft);
        host.publishItem({
          id: "reply-visible",
          kind: "agent-message",
          content: "First reply",
          turn_id: turnId,
          attachment_count: 0,
          truncated: false,
        });
        if (phase !== "running")
          host.publishLive({
            status: "idle",
            revision: nextRevision.shown.revision + 2,
            sendEnabled: true,
            stopEnabled: false,
          });
      });
      const snapshot = host.view.result.current;
      expect(snapshot.page?.events.find(({ id }) => id === "reply-visible")?.content).toBe(
        "First reply",
      );
      expect(snapshot.busy).toBe(false);
      expect(snapshot.controlReady).toBe(true);
      expect(snapshot.canSend).toBe(phase !== "running");
      expect(nativeInputs).toEqual(["First turn"]);
      await act(async () => {
        if (phase === "running") await host.steer(turnId);
        else await host.send();
      });
      expect(host.writes).toHaveLength(phase === "running" ? 1 : 2);
      expect(host.steers).toHaveLength(phase === "running" ? 1 : 0);
      expect(host.queueAppends).toHaveLength(0);
      if (phase === "running")
        expect(host.steers[0]).toMatchObject({ text: draft, turnId, attachmentIds: [attachment] });
      else expect(host.writes[1]).toMatchObject({ text: draft, attachmentIds: [attachment] });
      expect(nativeInputs).toEqual(phase === "refused" ? ["First turn"] : ["First turn", draft]);
      expect(host.view.result.current.message).toBe(phase === "refused" ? draft : "");
    } finally {
      await act(async () => releaseRead());
    }
  },
);

it("keeps a verified Claude follow-up when the stream beats the ack and a late read lags", async () => {
  const ack = deferred<Accepted>();
  const host = await open(nextRevision, () => ack.promise);
  const releaseRead = host.holdNextLiveRead();
  try {
    await act(async () => {
      const first = host.send();
      const { requestId } = host.writes[0]!;
      host.publishLive({ ...runningTurn(requestId), revision: nextRevision.shown.revision + 2 });
      ack.resolve(managedAck(requestId));
      await first;
    });
    expect(host.calls).toContain("live");
    expect(host.view.result.current.controlReady).toBe(true);
    host.setHostLive({ status: "idle", sendEnabled: true, turnId: undefined });
    await act(async () => releaseRead());
    expect(host.view.result.current.live?.turnId).toBe(host.writes[0]!.requestId);
    expect(host.view.result.current.canSend).toBe(false);
  } finally {
    await act(async () => releaseRead());
  }
});

it.each([
  "other turn",
  "other owner",
  "other session",
  "same revision",
  "null native ID",
  "other native ID",
  "other request",
  "other boot",
  "queued",
  "control change",
] as const)("does not clear an unverified Claude follow-up fence (%s)", async (scenario) => {
  const ack = deferred<Accepted>();
  const host = await open(nextRevision, () => ack.promise);
  const releaseRead = host.holdNextLiveRead();
  let releaseControl: (() => void) | undefined;
  try {
    await act(async () => {
      const first = host.send();
      const { requestId } = host.writes[0]!;
      ack.resolve({
        ...managedAck(scenario === "other request" ? "another" : requestId),
        ...(scenario === "null native ID" && { nativeMessageId: null }),
        ...(scenario === "other native ID" && { nativeMessageId: "another" }),
        ...(scenario === "queued" && { status: "queued" as const }),
        ...(scenario === "other session" && { sessionId: "another" }),
        ...(scenario === "other boot" && { runtimeBootId: "another" }),
      });
      await first;
    });
    expect(host.calls).toContain("live");
    const turnId = scenario === "other turn" ? "unrelated" : host.writes[0]!.requestId;
    await act(async () => {
      if (scenario === "control change") releaseControl = host.startControlRead();
      host.publishLive({
        ...runningTurn(turnId),
        ...(scenario === "other owner" && { executionLocation: "external" as const }),
        ...(scenario === "same revision" && { revision: nextRevision.shown.revision }),
      });
      host.view.result.current.setMessage(draft);
    });
    expect(host.view.result.current.capabilities?.features.steer?.available).toBe(true);
    expect(host.view.result.current.controlReady).toBe(false);
    await act(async () => {
      await host.steer(turnId);
    });
    expect(host.steers).toHaveLength(0);
    expect(host.view.result.current.message).toBe(draft);
  } finally {
    await act(async () => {
      releaseControl?.();
      releaseRead();
    });
  }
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
    expect(host.view.result.current.capabilities?.features.steer?.available).toBe(true);
    const check = host.holdSteerCheck();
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
    expect(host.view.result.current.capabilities?.features.steer?.available).toBe(true);
    const context = {
      attachmentNames: ["old.txt"],
      attachmentFiles: [new File(["abc"], "old.txt")],
      resources: [],
      restore: () => false,
    };
    const original = {
      hasContext: true,
      snapshot: vi.fn(() => context),
      take: vi.fn(() => context),
      restore: vi.fn(() => true),
      focus: vi.fn(),
    };
    const unregister = host.view.result.current.registerSendDraft(original);
    const check = host.holdSteerCheck();
    let submission!: ReturnType<typeof host.steer>;
    await act(async () => {
      submission = host.steer();
      await check.entered;
    });
    expect(original.snapshot).toHaveBeenCalledTimes(1);
    unregister();
    const replacement = { ...original, snapshot: vi.fn(), take: vi.fn() };
    host.view.result.current.registerSendDraft(replacement);
    await act(async () => {
      host.publishItem(reply("final-reply", "The last turn is complete"));
      host.publishLive({ status: "idle", revision: revision + 1, sendEnabled: true });
    });
    expect(host.view.result.current.page?.events.at(-1)?.id).toBe("final-reply");
    await act(async () => check.release());
    expect(host.writes).toMatchObject([{ expectedRevision: revision }]);
    expect(host.steers).toHaveLength(0);
    expect(original.take).not.toHaveBeenCalled();
    expect(replacement.take).not.toHaveBeenCalled();
    expect(replacement.snapshot).not.toHaveBeenCalled();
    expect(host.view.result.current.detachedOutcomeDraft?.attachmentIds).toEqual([attachment]);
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
        {
          text: draft,
          afterEventId: "final-reply",
          recover: expect.any(Function),
          attachmentNames: ["old.txt"],
        },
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
