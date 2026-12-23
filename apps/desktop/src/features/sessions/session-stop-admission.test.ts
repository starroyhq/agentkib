import type { Live } from "@agentkib/web-client";
import { expect, it } from "vitest";
import {
  liveAdmissionEvidence,
  reduceSendAdmission,
  type AdmissionEvent,
  type LiveAdmissionSource,
  type SendAdmission,
} from "../../../../../packages/session-ui/src/conversation/sessions/session-send-admission";
import {
  observeStop,
  stopAdmissionPhase,
  stopPermit,
  stopTarget,
  stopVisible,
  type StopObservation,
} from "../../../../../packages/session-ui/src/conversation/sessions/session-stop-admission";

const start = { version: 0 };
const active = {
  sessionId: "session",
  revision: 2,
  stopEnabled: true,
  sendEnabled: false,
  turnId: "A",
  status: "running",
} as Live;
const first = liveAdmissionEvidence(active, "stream");
const enabled = reduceSendAdmission(start, {
  type: "live",
  evidence: first,
  publish: true,
  completeSnapshot: true,
});
const denied = { ...active, stopEnabled: false };
const idle = { ...denied, turnId: undefined, status: "idle", sendEnabled: true } as Live;
const next = { ...active, turnId: "B", revision: 3 };

function frame(
  state: SendAdmission,
  live: Live,
  source: LiveAdmissionSource,
  options: Partial<Extract<AdmissionEvent, { type: "live" }>> = {},
) {
  return reduceSendAdmission(state, {
    type: "live",
    evidence: liveAdmissionEvidence(live, source, true),
    publish: true,
    ...(source === "read" && {
      started: state.live,
      startedStop: { observation: state.stop },
    }),
    ...options,
  });
}

it("enumerates the stop evidence decision table", () => {
  const baseline: StopObservation = { awaitingBaseline: true };
  const priorCases = [
    { prior: undefined, kind: "new" },
    { prior: baseline, kind: "baseline" },
    { prior: enabled.stop!, kind: "positive" },
    { prior: frame(enabled, denied, "stream").stop!, kind: "negative" },
  ] as const;
  const incoming = [
    { live: active, kind: "same" },
    { live: next, kind: "replacement" },
    { live: denied, kind: "denial" },
    { live: idle, kind: "idle" },
    { live: { ...active, cancelling: true }, kind: "cancel" },
    { live: { ...active, revision: 1 }, kind: "old" },
  ] as const;
  const sources = ["stream", "read", "retained"] as const;
  const both = [false, true] as const;
  let edges = 0;
  for (const { prior, kind } of priorCases) {
    for (const { live, kind: result } of incoming)
      for (const source of sources)
        for (const publish of both)
          for (const completeSnapshot of both)
            for (const stopVerified of both)
              for (const current of both) {
                const event = {
                  type: "live" as const,
                  evidence: liveAdmissionEvidence(live, source, true),
                  startedStop: current ? { observation: prior } : { observation: {} },
                  publish,
                  completeSnapshot,
                  stopVerified,
                };
                const target = observeStop(prior, event)?.target?.turnId;
                const accepted =
                  (source === "read" && current) || (source === "stream" && completeSnapshot);
                const keepsOriginal =
                  !accepted ||
                  (result === "old" && (kind === "positive" || kind === "negative")) ||
                  (result === "same" && !publish && !stopVerified);
                const newTarget =
                  result === "denial" || result === "idle" || result === "cancel"
                    ? undefined
                    : publish || (stopVerified && kind === "positive" && result === "same")
                      ? live.turnId
                      : undefined;
                const expected = keepsOriginal ? prior?.target?.turnId : newTarget;
                expect(
                  target,
                  JSON.stringify({
                    kind,
                    result,
                    source,
                    publish,
                    completeSnapshot,
                    stopVerified,
                    current,
                  }),
                ).toBe(expected);
                edges++;
              }
  }
  expect(edges).toBe(1_152);
});

it.each([
  [{ type: "invalidate", reason: "authority" }, "authority"],
  [{ type: "invalidate", reason: "busy" }, "busy"],
  [{ type: "invalidate", reason: "workspace" }, "workspace"],
  [{ type: "invalidate", reason: "inconsistent" }, "inconsistent"],
  [{ type: "directory", binding: "missing" }, "unlisted"],
  [{ type: "directory", binding: "changed" }, "workspace"],
  [{ type: "transport-lost" }, "disconnected"],
  [{ type: "stop-invalidated" }, "unverified"],
] as const)("revokes the original stop on %o and requires a new baseline", (event, phase) => {
  const revoked = reduceSendAdmission(enabled, event);
  expect(stopAdmissionPhase(revoked)).toBe(phase);
  const prematurelyReady = reduceSendAdmission(revoked, { type: "stream-ready" });
  expect(stopPermit(prematurelyReady)).toBeUndefined();
  const replay = frame(prematurelyReady, active, "stream");
  expect(stopPermit(replay)).toBeUndefined();
  const lateRead = frame(replay, active, "read", {
    started: enabled.live,
    startedStop: { observation: enabled.stop },
  });
  expect(stopPermit(lateRead)).toBeUndefined();
  const full = frame(lateRead, active, "stream", { completeSnapshot: true });
  const verified = reduceSendAdmission(full, { type: "verified" });
  if (phase === "unlisted") expect(stopPermit(verified)).toBeUndefined();
  else {
    expect(stopPermit(verified)).toMatchObject({ turnId: "A", revision: 2 });
    expect(stopPermit(verified)).not.toBe(stopPermit(enabled));
  }
});

it("keeps only the original pending stop until its own refusal or a verified end", () => {
  const original = stopPermit(enabled)!;
  const pending = reduceSendAdmission(enabled, {
    type: "stop-started",
    requestId: "original",
    target: original,
  });
  expect(stopAdmissionPhase(pending)).toBe("pending");
  const progress = frame(pending, { ...active, revision: 3 }, "stream");
  expect(stopAdmissionPhase(progress)).toBe("pending");
  expect(reduceSendAdmission(progress, { type: "stop-refused", requestId: "other" })).toBe(
    progress,
  );
  expect(stopAdmissionPhase(frame(progress, { ...idle, revision: 3 }, "stream"))).toBe("denied");
  expect(stopPermit(frame(progress, next, "stream"))?.turnId).toBe("B");
  const refused = reduceSendAdmission(progress, { type: "stop-refused", requestId: "original" });
  expect(stopAdmissionPhase(refused)).toBe("unverified");
  expect(stopPermit(frame(refused, { ...active, revision: 4 }, "read"))?.revision).toBe(4);
});

it("preserves only continuous permission for the shown turn across a pending history refresh", () => {
  const refreshing = reduceSendAdmission(enabled, { type: "stop-refresh" });
  expect(stopPermit(refreshing)).toBe(stopPermit(enabled));
  const changed = frame(refreshing, next, "stream");
  expect(stopAdmissionPhase(changed)).toBe("allowed");
  const rechecked = reduceSendAdmission(changed, { type: "verified" });
  expect(stopPermit(rechecked)?.turnId).toBe("B");
  const withdrawn = frame(refreshing, denied, "stream");
  const sameTurnAgain = frame(withdrawn, { ...active, revision: 3 }, "stream");
  expect(stopPermit(sameTurnAgain)).toBeUndefined();
});

it("can stop a compacting turn while send is denied, and treats unknown revisions as missing evidence", () => {
  expect(stopTarget({ ...active, activity: "compacting" }, "owned", 0)).toMatchObject({
    turnId: "A",
    revision: 0,
  });
  expect(stopTarget(active, "owned", null)).toBeUndefined();
  expect(stopTarget({ ...active, turnId: "" }, "owned", 2)).toBeUndefined();
  expect(stopTarget({ ...active, cancelling: true }, "owned", 2)).toBeUndefined();
  expect(stopTarget({ ...active, status: "outcome-unknown" }, "owned", 2)).toBeUndefined();
  expect(
    stopTarget({ ...active, reconciliation: { phase: "unconfirmed" } }, "owned", 2),
  ).toBeUndefined();
  expect(stopTarget(denied, "owned", 2)).toBeUndefined();
});

it("hides the stop control when the host has not granted stop capability", () => {
  expect(stopVisible({ ...active, stopEnabled: false }, false, false, true)).toBe(false);
  expect(stopVisible({ ...active, stopEnabled: false }, true, false, true)).toBe(false);
  expect(stopVisible(active, false, true, false)).toBe(false);
  expect(stopVisible(active, false, true, true)).toBe(true);
  expect(stopVisible(active, false, false, true)).toBe(true);
});
