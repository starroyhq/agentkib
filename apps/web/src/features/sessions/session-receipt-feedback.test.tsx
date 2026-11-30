import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ControlReceipt, WebClient } from "@agentkib/web-client";
import { render } from "../conversation/web-reader-test-utils";
import { REMOTE_CONTROL_OUTCOMES } from "../../../../../packages/runtime-protocol/src";
import { SessionOutcomeAction } from "../../../../../packages/session-ui/src/conversation/sessions/session-outcome-action";
import {
  readPendingControlReceipt,
  reconcileControlReceipt,
} from "../../../../../packages/session-ui/src/session-control-receipts";
import { pendingScope, readPending, rememberPending, subscribePending } from "@agentkib/session-ui";

afterEach(cleanup);

const pending = {
  requestId: "11111111-1111-4111-8111-111111111111",
  sessionId: "session",
  kind: "send",
} as const;

it.each([
  ["en-US", "Continue"],
  ["zh-CN", "继续"],
  ["zh-Hant", "繼續"],
  ["ja-JP", "続ける"],
] as const)(
  "keeps the fallback action in %s and never renders a manual Continue button",
  (locale, label) => {
    const submit = vi.fn();
    const continueOutcome = vi.fn();
    const eligible = vi.fn(() => false);
    const composer = () => (
      <form onSubmit={submit}>
        <SessionOutcomeAction
          session={{
            locale,
            busy: false,
            selectedOutcomes: [pending],
            canContinueOutcome: eligible,
            continueOutcome,
          }}
          actions={["send"]}
          fallback={<button type="button">Send</button>}
        />
        <button type="button">Stop</button>
      </form>
    );
    const view = render(composer());
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();

    eligible.mockReturnValue(true);
    view.rerender(composer());
    expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    expect(continueOutcome).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  },
);

it.each([
  ["unrecognized phase", { status: "queued" }, "unconfirmed"],
  ["another turn", { status: "not-dispatched", turnId: "different-turn" }, "unconfirmed"],
  ["another runtime", { status: "accepted", runtimeBootId: "other-boot" }, "unconfirmed"],
  ["matched refusal", { status: "not-dispatched" }, undefined],
  ["matched acceptance", { status: "accepted" }, "accepted"],
] as const)(
  "uses only exact settlement proof for an interaction with %s",
  async (_case, patch, outcome) => {
    const entry = {
      ...pending,
      kind: "approve",
      interaction: { requestId: 17, turnId: "turn" },
      runtimeBootId: "boot",
    } as const;
    const scope = pendingScope("", "receipt-proof");
    const response = { ...accepted, operation: entry.kind, turnId: "turn", ...patch };
    const receipt = vi.fn(async () => response);
    const request = vi.fn();
    const client = { receipt, request } as unknown as WebClient;
    const record = vi.fn();
    const changed = vi.fn();
    rememberPending(scope, entry);
    const unsubscribe = subscribePending(changed);
    try {
      await expect(
        reconcileControlReceipt(client, scope, entry, () => true, record),
      ).resolves.toEqual(outcome === "unconfirmed" ? undefined : response);
      if (outcome === "unconfirmed") {
        expect(record).toHaveBeenCalledExactlyOnceWith(entry, outcome);
        expect(changed).not.toHaveBeenCalled();
        expect(readPending(scope)).toMatchObject([entry]);
      } else {
        expect(record).not.toHaveBeenCalled();
        expect(changed).toHaveBeenCalledExactlyOnceWith({
          scope,
          entry: expect.objectContaining(entry),
          outcome,
        });
        expect(readPending(scope)).toEqual([]);
      }
      expect(receipt).toHaveBeenCalledExactlyOnceWith(entry.requestId);
      expect(request).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      sessionStorage.removeItem(scope);
    }
  },
);

const accepted = {
  found: true,
  requestId: pending.requestId,
  sessionId: pending.sessionId,
  operation: pending.kind,
  status: "accepted",
  completionObserved: false,
} satisfies ControlReceipt;
const orphaned = {
  ...accepted,
  executionMode: "claude-managed",
  status: "unknown",
  ack: { recovery: "orphaned-claude-command", accepted: false, completed: false },
} as const satisfies ControlReceipt;

it.each([
  ["missing", { found: false, requestId: pending.requestId }],
  ["unknown", { ...accepted, status: REMOTE_CONTROL_OUTCOMES.unknown }],
  ["retired command from another Provider", { ...orphaned, executionMode: "claude-follower" }],
  ["retired unrelated command", { ...orphaned, operation: "settings" }],
  ["another session", { ...accepted, sessionId: "other" }],
  ["another operation", { ...accepted, operation: "stop" }],
  ["another identity", { ...accepted, requestId: "22222222-2222-4222-8222-222222222222" }],
  [
    "contradictory legacy marker",
    { ...accepted, recovery: "legacy-prepared" } as unknown as ControlReceipt,
  ],
] satisfies [string, ControlReceipt][])(
  "does not settle a stored identity from a %s receipt",
  async (_case, value) => {
    const receipt = vi.fn(async () => value);
    const request = vi.fn();
    const client = { receipt, request } as unknown as WebClient;
    await expect(readPendingControlReceipt(client, pending)).resolves.toBeUndefined();
    expect(receipt).toHaveBeenCalledExactlyOnceWith(pending.requestId);
    expect(request).not.toHaveBeenCalled();
  },
);

it.each([
  ["accepted", accepted],
  ["not dispatched", { ...accepted, status: REMOTE_CONTROL_OUTCOMES.notDispatched }],
  ["retired Claude command with unknown outcome", orphaned],
  [
    "legacy prepared",
    {
      found: true,
      requestId: pending.requestId,
      status: REMOTE_CONTROL_OUTCOMES.notDispatched,
      recovery: "legacy-prepared",
      completionObserved: false,
    },
  ],
] satisfies [string, ControlReceipt][])(
  "accepts exact %s proof without issuing another operation",
  async (_case, value) => {
    const receipt = vi.fn(async () => value);
    const request = vi.fn();
    const client = { receipt, request } as unknown as WebClient;
    await expect(readPendingControlReceipt(client, pending)).resolves.toEqual(value);
    expect(receipt).toHaveBeenCalledExactlyOnceWith(pending.requestId);
    expect(request).not.toHaveBeenCalled();
  },
);
