import { expect, it, vi } from "vitest";
import { WebClient, type Access, type ConversationSessionSummary } from "@agentkib/web-client";
import { claimSessionContinuation, openSessionContinuation } from "@agentkib/session-ui";
import {
  acceptSessionDegradationScope,
  trackSessionInput,
} from "../../../../../packages/session-ui/src/conversation/sessions/session-control-notice";
import {
  sessionInputReceiptPresentation,
  settleSessionInputReceipt,
} from "../../../../../packages/session-ui/src/session-control-receipts";

const source: ConversationSessionSummary = {
  id: "source",
  agent: "antigravity",
  workspace_id: "workspace",
} as ConversationSessionSummary;
const access: Access = {
  status: "approved",
  protocolVersion: 2,
  experimentalEnabled: true,
  csrfToken: "fixture",
  bootId: "host",
  device: { id: "browser", name: "Browser", accessMode: "full", send: true, approve: false },
};
const target = { workspaceId: source.workspace_id, agent: "antigravity" } as const;
const draft = { text: "Keep my original draft", files: [], references: [] };
const entry = { requestId: "original", sessionId: source.id, kind: "send" } as const;
const acknowledgement = {
  requestId: entry.requestId,
  sessionId: source.id,
  accepted: false,
  completed: false,
  runtimeBootId: "original-runtime",
  controlOutcome: "not-dispatched",
  reason: "control_preflight_rejected",
} as const;
const refusal = {
  found: true,
  requestId: entry.requestId,
  sessionId: source.id,
  operation: entry.kind,
  workspaceId: target.workspaceId,
  executionMode: "antigravity-acp-managed",
  runtimeBootId: acknowledgement.runtimeBootId,
  expectedRevision: 6,
  status: "not-dispatched",
  completionObserved: false,
  ack: acknowledgement,
} as const;

async function awaitOriginalOutcome() {
  const client = new WebClient(vi.fn());
  acceptSessionDegradationScope(client, access);
  const opened = openSessionContinuation(client, source, access, draft)!;
  const onAccept = vi.fn();
  const lostTransport = vi.fn(async () => {
    throw new Error("Response lost");
  });
  await expect(
    trackSessionInput(
      client,
      {
        current: source,
        access,
        ...entry,
        action: "send",
        observed: { revision: 6, runtimeBootId: acknowledgement.runtimeBootId },
        draft,
        afterAccepted: onAccept,
      },
      { current: access },
      { current: [source] },
      () => "control_preflight_rejected",
      lostTransport,
    ),
  ).rejects.toThrow("Response lost");
  expect(lostTransport).toHaveBeenCalledOnce();
  const canContinue = () => {
    const claim = claimSessionContinuation(opened, opened.read(), target);
    claim?.cancelUnsent();
    return !!claim;
  };
  expect(canContinue()).toBe(false);
  return {
    onAccept,
    canContinue,
    settle: (value: Parameters<typeof settleSessionInputReceipt>[4]) =>
      settleSessionInputReceipt(client, access, [source], entry, value),
  };
}

it.each([
  ["accepted outcome", { ack: { ...acknowledgement, controlOutcome: "accepted" } }],
  ["accepted flag", { ack: { ...acknowledgement, accepted: true } }],
  [
    "queued work",
    {
      ack: {
        ...acknowledgement,
        queuedSubmission: {
          id: "work",
          clientUserMessageId: "original",
          status: "pending" as const,
        },
      },
    },
  ],
  ["ack runtime", { ack: { ...acknowledgement, runtimeBootId: "another-runtime" } }],
  ["other provider", { executionMode: "devin-print" }],
  ["other provider in the ack", { ack: { ...acknowledgement, executionMode: "devin-print" } }],
  ["unproven workspace", { workspaceId: null }],
  ["different write revision", { expectedRevision: 2 }],
])(
  "keeps a refusal with conflicting %s unresolved and the original draft fenced",
  async (_, patch) => {
    const outcome = await awaitOriginalOutcome();
    expect(outcome.settle({ ...refusal, ...patch })).toBe(false);
    expect(outcome.canContinue()).toBe(false);
    expect(outcome.onAccept).not.toHaveBeenCalled();
    expect(outcome.settle(refusal)).toBe(true);
    expect(outcome.canContinue()).toBe(true);
  },
);

it("settles a matching admitted source without reopening its continuation", async () => {
  const outcome = await awaitOriginalOutcome();
  expect(
    outcome.settle({
      ...refusal,
      status: "accepted",
      ack: {
        requestId: entry.requestId,
        sessionId: source.id,
        accepted: true,
        completed: false,
      },
    }),
  ).toBe(true);
  expect(outcome.canContinue()).toBe(false);
  expect(outcome.onAccept).toHaveBeenCalledOnce();
});

it("marks a matching Devin draft for editor cleanup when a late accepted receipt arrives", () => {
  const result = sessionInputReceiptPresentation(
    { requestId: "devin-request", sessionId: "devin-session", kind: "send" },
    {
      found: true,
      requestId: "devin-request",
      sessionId: "devin-session",
      workspaceId: "workspace",
      operation: "send",
      executionMode: "devin-print",
      runtimeBootId: "runtime",
      expectedRevision: 1,
      status: "accepted",
      completionObserved: false,
      ack: { accepted: true, requestId: "devin-request", sessionId: "devin-session" },
    },
    { text: "Devin message", onRefused: undefined },
    "Devin message",
  );
  expect(result.clearDraft).toBe(true);
  expect(
    sessionInputReceiptPresentation(
      { requestId: "devin-request", sessionId: "devin-session", kind: "send" },
      {
        found: true,
        requestId: "devin-request",
        sessionId: "devin-session",
        workspaceId: "workspace",
        operation: "send",
        executionMode: "devin-print",
        runtimeBootId: "runtime",
        expectedRevision: 1,
        status: "accepted",
        completionObserved: false,
        ack: { accepted: true, requestId: "devin-request", sessionId: "devin-session" },
      },
      { text: "Devin message", onRefused: undefined },
      "New local edit",
    ).clearDraft,
  ).toBe(false);
});
