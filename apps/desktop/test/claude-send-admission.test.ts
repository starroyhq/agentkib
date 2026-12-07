import { REMOTE_ERROR_CONTRACT } from "@agentkib/runtime-protocol";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { claudeSendAccess } from "../electron/main/web/claude-dispatch";
import { ClaudeSendHistory } from "../../../packages/backend/src/agents/claude/claude-send-history";

import type { ClaudeRecord } from "../../../packages/backend/src/agents/claude/claude-managed-record";
import type { ClaudeHostState } from "../../../packages/backend/src/agents/claude/claude-host-state";

type Frame = {
  revision: number;
  atMs: number;
  boot?: string;
  binding?: string;
  managed?: boolean;
  settings?: string;
  settingsActor?: string;
  takeoverActor?: string;
  turn?: string | null;
  turnActor?: string;
  status?: string;
  reason?: string;
};

type AttemptResult = {
  nativeInputs: number;
  outcome: string;
  reason: string | null;
};

const { scenarios } = JSON.parse(
  readFileSync(
    new URL(
      "../../../packages/runtime-protocol/test/fixtures/send-admission-scenarios.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as {
  scenarios: {
    id: string;
    hostSendAdmissionVersion: number | null;
    shown: { revision: number };
    action: { actor: string };
    timeline: Frame[];
    refreshAtMs?: number;
    expected: AttemptResult & {
      firstAttempt?: AttemptResult;
      keepDraft: boolean;
      automaticRetries: number;
      maxClientHoldMs: number;
    };
  }[];
};

it.each(scenarios)("checks host send admission for $id", async (scenario) => {
  let now = 0;
  const history = new ClaudeSendHistory({
    now: () => now,
    read: (read) => read(),
    sleep: async (milliseconds) => {
      now += milliseconds;
    },
  });
  const pending = [...scenario.timeline];
  let facts = {
    revision: 0,
    boot: "boot",
    binding: "managed",
    source: "native",
    workspace: "workspace",
    managed: true,
    settings: "default",
    turn: null as string | null,
  };
  let live: Record<string, unknown>;
  const project = () => {
    while (pending[0] && pending[0].atMs <= now) {
      const { status = "idle", reason, atMs: _at, ...frame } = pending.shift()!;
      facts = { ...facts, ...frame };
      // Attribution applies to a transition, not later incidental projections.
      history.observe("s", {
        ...facts,
        executionMode: facts.managed ? "claude-managed" : "claude-follower",
      });
      delete (facts as Partial<Frame>).settingsActor;
      delete (facts as Partial<Frame>).takeoverActor;
      delete (facts as Partial<Frame>).turnActor;
      live = {
        revision: facts.revision,
        runtimeBootId: facts.boot,
        turnId: facts.turn,
        status: status === "reconciling" ? "idle" : status,
        sendEnabled: status === "idle",
        ...(reason !== undefined && { reason }),
        ...(status === "reconciling" && { reconciliation: { phase: status } }),
      };
    }
    return live!;
  };
  let nativeInputs = 0;
  const attempt = async (requestId: string): Promise<AttemptResult> => {
    try {
      const initial = project();
      if (scenario.hostSendAdmissionVersion) {
        const input = {
          requestId,
          expectedRevision: scenario.shown.revision,
          deviceId: scenario.action.actor,
        };
        await history.waitForTurn("s", input, project);
        history.assertReady("s", input, project());
      } else {
        if (initial.revision !== scenario.shown.revision) throw new Error("stale_state");
        if (!initial.sendEnabled) throw new Error("control_unavailable");
      }
      nativeInputs++;
      return { nativeInputs, outcome: "accepted", reason: null };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return { nativeInputs, outcome: "not-dispatched", reason: error.message };
    }
  };
  const first = await attempt("first-request");
  const retry = Object.values(REMOTE_ERROR_CONTRACT).find(
    (entry) => entry.code === first.reason,
  )?.retry;
  if (scenario.expected.firstAttempt) {
    expect(first).toEqual(scenario.expected.firstAttempt);
    expect(now).toBe(4_000);
  }
  if (scenario.refreshAtMs !== undefined) now = Math.max(now, scenario.refreshAtMs);
  const retryAfterRefresh = retry === "after-refresh" && project().status === "idle";
  expect(retryAfterRefresh ? 1 : 0).toBe(scenario.expected.automaticRetries);
  const result = retryAfterRefresh ? await attempt("retry-request") : first;
  expect(result).toEqual({
    nativeInputs: scenario.expected.nativeInputs,
    outcome: scenario.expected.outcome,
    reason: scenario.expected.reason,
  });
  expect(result.reason !== null).toBe(scenario.expected.keepDraft);
  expect(now).toBeLessThanOrEqual(scenario.expected.maxClientHoldMs);
});

it("admits an idle send at the exact revision before any history is observed", () => {
  const history = new ClaudeSendHistory();
  const input = { deviceId: "this-device", expectedRevision: 4 };
  const live = { revision: 4, sendEnabled: true, status: "idle" };
  expect(() => history.assertReady("s", input, live)).not.toThrow();
  expect(() => history.assertReady("s", { ...input, expectedRevision: 3 }, live)).toThrow(
    "send-admission-revision-unavailable",
  );
  expect(() => history.assertReady("s", { ...input, expectedRevision: 5 }, live)).toThrow(
    "send-admission-revision-unavailable",
  );
});

it("shares one deadline with the reconciliation ahead of the send", async () => {
  let now = 0;
  const history = new ClaudeSendHistory({
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    read: (read) => read(),
  });
  const input = { expectedRevision: 1, deviceId: "this-device" };
  const reconciliation = Promise.withResolvers<void>();
  const waiting = history.waitForReconciliation(input, reconciliation.promise);
  now = 3_700;
  reconciliation.resolve();
  await expect(waiting).resolves.toBe(true);
  const live = {
    revision: 1,
    sendEnabled: true,
    status: "idle",
    reconciliation: { phase: "reconciling" },
  };
  await expect(history.waitForTurn("s", input, () => live)).rejects.toThrow(
    "send-admission-unsettled",
  );
  expect(now).toBe(4_000);
});

it("does not advertise admission if the connected runtime is starting or older", () => {
  expect(claudeSendAccess(() => undefined)).toEqual({});
  expect(claudeSendAccess(() => ({ capabilities: [] }))).toEqual({});
  expect(claudeSendAccess(() => ({ capabilities: ["claude-send-admission-v1"] }))).toEqual({
    sendAdmissionVersion: 1,
  });
});

it("checks binding and settings without treating a rollback before stdin as a turn", () => {
  const history = new ClaudeSendHistory();
  const record = { nativeId: "native", workspaceId: "workspace", released: false } as ClaudeRecord;
  const host = { revision: 0, settings: {} } as ClaudeHostState;
  history.capture(
    "s",
    {
      revision: 5,
      runtimeBootId: "boot",
      executionMode: "claude-managed",
      turnId: null,
    },
    record,
    host,
  );
  const input = {
    expectedRevision: 5,
    runtimeBootId: "boot",
    requestId: "pending",
    deviceId: "this-device",
  };
  history.beforeWrite(
    "s",
    input,
    { revision: 6, turnId: "pending" },
    record,
    host,
    () => undefined,
  );
  expect(history.reason("s", 5, 5, "other-device")).toBeUndefined();
  expect(() =>
    history.beforeWrite(
      "s",
      input,
      { revision: 6, turnId: "pending" },
      record,
      { ...host, settings: { effort: "high" } },
      () => undefined,
    ),
  ).toThrow("settings-changed");
});

it.each([
  {
    title: "admits a send after settling the recorded turn",
    turnId: "recorded-turn",
    reason: null,
  },
  {
    title: "rejects an orphaned turn from another device when settlement reveals it",
    turnId: "other-device-orphan",
    reason: "turn-interleaved",
  },
])("$title at the same revision", ({ turnId, reason }) => {
  const history = new ClaudeSendHistory();
  const host = { revision: 0, settings: {} } as ClaudeHostState;
  const record = {
    nativeId: "native",
    workspaceId: "workspace",
    released: false,
    snapshot: { revision: 5, status: "outcome-unknown", turnId: "recorded-turn" },
  } as ClaudeRecord;
  const live = {
    revision: 5,
    runtimeBootId: "boot",
    executionMode: "claude-managed",
    status: "idle",
    turnId: null,
  };
  history.capture("s", live, record, host);

  // Cold reconciliation can expose a turn without advancing the revision or restoring its actor.
  const snapshot = { ...record.snapshot, status: "idle", turnId };
  const input = {
    expectedRevision: 5,
    runtimeBootId: "boot",
    requestId: "new-request",
    deviceId: "this-device",
  };
  const send = () =>
    history.beforeWrite("s", input, snapshot, { ...record, snapshot }, host, () => undefined);
  if (reason) expect(send).toThrow(reason);
  else expect(send).not.toThrow();
});

it("counts changes in send facts instead of consuming the history on display updates", () => {
  const history = new ClaudeSendHistory();
  const facts = {
    boot: "boot",
    binding: "managed",
    managed: true,
    source: "native",
    workspace: "workspace",
    settings: "original",
    turn: null,
  };
  history.observe("s", { ...facts, revision: 10 });
  for (let revision = 11; revision <= 100; revision++) history.observe("s", { ...facts, revision });
  expect(history.reason("s", 10, 100, "this-device")).toBeUndefined();
  history.observe("s", { ...facts, revision: 104, settings: "changed" });
  expect(history.reason("s", 10, 104, "this-device")).toBe("settings-changed");
  expect(history.reason("s", 103, 104, "this-device")).toBe("settings-changed");
  for (let revision = 105; revision <= 170; revision++)
    history.observe("s", { ...facts, revision, settings: String(revision) });
  expect(history.reason("s", 100, 170, "this-device")).toBe("send-admission-revision-unavailable");
});

it.each(["execution mode", "runtime boot"] as const)(
  "restarts revision comparisons after a change of %s",
  (change) => {
    const history = new ClaudeSendHistory();
    const facts = {
      boot: "original",
      binding: "native",
      executionMode: "claude-managed",
      managed: true,
      source: "native",
      workspace: "workspace",
      settings: "original",
      turn: null,
    };
    history.observe("s", {
      ...facts,
      revision: 44,
      ...(change === "execution mode" && {
        executionMode: "claude-follower",
        managed: false,
        binding: "terminal",
      }),
    });
    const current = {
      ...facts,
      revision: 6,
      boot: change === "runtime boot" ? "replacement" : facts.boot,
    };
    history.observe("s", current);
    expect(history.reason("s", 6, 6, "this-device")).toBeUndefined();
    expect(history.reason("s", 44, 6, "this-device")).toBe(
      change === "runtime boot" ? "runtime-restarted" : "binding-changed",
    );

    history.observe("s", { ...current, revision: 5 });
    expect(history.reason("s", 5, 5, "this-device")).toBe("send-admission-revision-unavailable");
    expect(history.reason("s", 6, 6, "this-device")).toBeUndefined();
  },
);

const managedSample = {
  boot: "boot",
  binding: "managed",
  executionMode: "claude-managed",
  managed: true,
  source: "native",
  workspace: "workspace",
  settings: "original",
  turn: null,
};

const terminalSample = {
  ...managedSample,
  binding: "terminal",
  executionMode: "claude-follower",
  managed: false,
};

it("does not reassign an older terminal click to a wider managed revision range", () => {
  const history = new ClaudeSendHistory();
  history.observe("s", { ...terminalSample, revision: 44 });
  history.observe("s", { ...managedSample, revision: 6, binding: "released", managed: false });
  history.observe("s", { ...managedSample, revision: 6, takeoverActor: "owner-device" });
  expect(history.reason("s", 6, 6, "owner-device")).toBeUndefined();

  const delivered = { ...managedSample, turn: "first-turn", turnActor: "owner-device" };
  history.observe("s", { ...delivered, revision: 7 });
  history.observe("s", { ...delivered, revision: 61 });

  expect(history.reason("s", 44, 61, "other-device")).toBe("binding-changed");
  expect(history.reason("s", 43, 61, "other-device")).toBe("send-admission-revision-unavailable");
  expect(history.reason("s", 61, 61, "other-device")).toBeUndefined();
  history.observe("s", { ...delivered, revision: 62, turn: "next-turn" });
  expect(history.reason("s", 43, 62, "other-device")).toBe("turn-interleaved");
});

it("ignores a stale managed setting sample after observing the terminal clock", () => {
  const history = new ClaudeSendHistory();
  const updated = { ...managedSample, settings: "updated", settingsActor: "settings-device" };
  history.observe("s", { ...managedSample, revision: 400 });
  history.observe("s", { ...updated, revision: 451 });
  history.observe("s", { ...updated, revision: 500 });
  history.observe("s", { ...terminalSample, revision: 44 });
  history.observe("s", { ...managedSample, revision: 480 });
  expect(history.reason("s", 500, 500, "other-device")).toBeUndefined();
  history.observe("s", { ...updated, revision: 501 });
  expect(history.reason("s", 497, 501, "other-device")).toBeUndefined();
  expect(history.reason("s", 400, 501, "other-device")).toBe("settings-changed");
});
