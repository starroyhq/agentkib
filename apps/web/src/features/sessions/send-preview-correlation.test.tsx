// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import sample from "../../../../../packages/runtime-protocol/test/fixtures/conversation-input-correlation.json";
import type { ConversationEvent } from "@agentkib/web-client";
import { useSendPreviews } from "../../../../../packages/session-ui/src/session-control";

const a = { requestId: "send-a", text: "Identical", afterEventId: "anchor" };
const b = { requestId: "send-b", text: "Identical", precedingRequestIds: [a.requestId] };
const native = (id: string, extra: Partial<ConversationEvent> = {}): ConversationEvent => ({
  id,
  kind: "user-message",
  content: "Identical",
  truncated: false,
  attachment_count: 0,
  ...extra,
});

function fixture(events: ConversationEvent[] = []) {
  const view = renderHook(
    ({ sessionId, scope, events }) => useSendPreviews(sessionId, scope, events),
    {
      initialProps: { sessionId: "session", scope: "device", events },
    },
  );
  act(() => {
    view.result.current.put("device", "session", a);
    view.result.current.put("device", "session", b);
  });
  return view;
}
describe("request-bound user previews", () => {
  it.each([
    ["first send after handover", native(a.requestId), true],
    ["first resumed turn with screenshot", native(a.requestId, { attachment_count: 1 }), true],
    ["deferred inserted input", native(a.requestId, { turn_id: "next" }), true],
    ["inline inserted input", native("inserted", { clientUserMessageId: a.requestId }), true],
    ["native input already present before write settles", native(a.requestId), true],
    ["first send after compression", native(a.requestId, { turn_id: "compact-ended" }), true],
    ["old format with no proof of terminal authorship", native("terminal-human"), false],
    ["command result is not a user row", native(a.requestId, { kind: "agent-message" }), false],
    ["queue insertion without its dispatch identity", native("queue-identity"), false],
    ["ephemeral exact ID", native(a.requestId, { ephemeral: true }), false],
    [
      "ephemeral inserted input",
      native("ephemeral", { ephemeral: true, clientUserMessageId: a.requestId }),
      false,
    ],
  ] as const)("%s", (_name, event, verified) => {
    const { result } = fixture([event]);
    expect(result.current.projection.sendPreviewCorrelation.nativeIds.has(a.requestId)).toBe(
      verified,
    );
    expect(result.current.projection.sendPreviewCorrelation.nativeIds.has(b.requestId)).toBe(false);
  });

  it("keeps each preview across restart, empty tail and a different session or reader", () => {
    const { result, rerender } = fixture();
    rerender({ sessionId: "other", scope: "device", events: [native(a.requestId)] });
    expect(result.current.projection.pendingMessagePreviews).toBeUndefined();
    rerender({ sessionId: "session", scope: "other-device", events: [native(a.requestId)] });
    expect(result.current.projection.pendingMessagePreviews).toBeUndefined();
    rerender({ sessionId: "session", scope: "device", events: [] });
    expect(
      result.current.projection.pendingMessagePreviews?.map(({ requestId }) => requestId),
    ).toEqual([a.requestId, b.requestId]);
    rerender({
      sessionId: "session",
      scope: "device",
      events: [native("inserted", { clientUserMessageId: a.requestId })],
    });
    expect([...result.current.projection.sendPreviewCorrelation.nativeIds]).toEqual([
      [a.requestId, "inserted"],
    ]);
  });

  it("hands off only the acknowledged queued send and clears its progress", () => {
    const { result } = fixture();
    act(() => result.current.setPendingSend({ ...a, sessionId: "session", sending: true }));
    act(() =>
      result.current.settleReceipt(
        "device",
        { sessionId: "session", requestId: a.requestId, kind: "send" },
        {
          found: true,
          requestId: a.requestId,
          sessionId: "session",
          operation: "send",
          status: "accepted",
          completionObserved: false,
          ack: {
            accepted: true,
            completed: false,
            status: "queued",
            queuedSubmission: {
              id: "queued-a",
              clientUserMessageId: a.requestId,
              status: "pending",
            },
          },
        },
      ),
    );
    expect(result.current.pendingSend).toBeUndefined();
    expect(result.current.projection.pendingMessagePreviews).toEqual([b]);
  });

  it.each(["evicted page", "native removal"] as const)(
    "only uses a verified preview as an anchor after %s",
    (change) => {
      const { result, rerender } = fixture([native(a.requestId)]);
      act(() => result.current.setPendingSend({ ...a, sessionId: "session", sending: true }));
      const events = change === "evicted page" ? [native("later message")] : [];
      if (change === "evicted page") rerender({ sessionId: "other", scope: "device", events: [] });
      rerender({ sessionId: "session", scope: "device", events });
      expect(result.current.pendingSend).toBeUndefined();
      expect(result.current.read("device", "session").map(({ requestId }) => requestId)).toEqual([
        a.requestId,
        b.requestId,
      ]);
      expect(result.current.projection.pendingMessagePreviews).toEqual([b]);
    },
  );

  it("reconciles the published alias, null retirement and missing-field fixtures in their own scopes", () => {
    const terminal = { ...a, requestId: sample.terminalReceipt.requestId };
    const retired = { ...a, requestId: sample.exitedWriterReceipt.requestId };
    const pending = { ...b, requestId: sample.pendingReceipt.requestId };
    const sessionId = sample.terminalReceipt.sessionId;
    const { result } = renderHook(() =>
      useSendPreviews(sessionId, "device", [native(sample.terminalReceipt.ack.nativeMessageId)]),
    );
    act(() => {
      for (const preview of [terminal, retired, pending])
        result.current.put("device", sessionId, preview);
      result.current.acknowledge("other-device", sessionId, retired.requestId, null);
      result.current.acknowledge("device", "other-session", retired.requestId, null);
      result.current.settleReceipt(
        "device",
        { sessionId, requestId: terminal.requestId, kind: "send" },
        { ...sample.terminalReceipt, found: true, status: "accepted" },
      );
      result.current.settleReceipt(
        "device",
        { sessionId, requestId: pending.requestId, kind: "send" },
        { ...sample.pendingReceipt, found: true, status: "unknown" },
      );
    });
    expect(result.current.projection.pendingMessagePreviews).toHaveLength(2);
    expect([...result.current.projection.sendPreviewCorrelation.nativeIds]).toEqual([
      [terminal.requestId, sample.terminalReceipt.ack.nativeMessageId],
    ]);
    act(() =>
      result.current.settleReceipt(
        "device",
        { sessionId, requestId: retired.requestId, kind: "send" },
        {
          ...sample.exitedWriterReceipt,
          ack: { ...sample.exitedWriterReceipt.ack, recovery: "orphaned-claude-command" },
          found: true,
          status: "unknown",
        },
      ),
    );
    expect(
      result.current.projection.pendingMessagePreviews?.map(({ requestId }) => requestId),
    ).toEqual([pending.requestId]);
  });
});
