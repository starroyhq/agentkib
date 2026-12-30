import assert from "node:assert/strict";
import type { Live } from "@agentkib/web-client";
import { expect, it } from "vitest";
import {
  liveAdmissionEvidence,
  reduceSendAdmission,
  sendAdmissionPhase,
  type AdmissionEvent as ControlAdmissionEvent,
  type AdmissionFence,
  type LiveAdmissionEvidence,
  type LiveAdmissionSource,
  type SendAdmission,
} from "../../../../../packages/session-ui/src/conversation/sessions/session-send-admission";

type AdmissionEvent = Exclude<ControlAdmissionEvent, { type: `stop-${string}` }>;

const fences: AdmissionFence[] = ["busy", "authority", "workspace", "unlisted", "inconsistent"];
const sources: LiveAdmissionSource[] = ["stream", "read", "retained"];
const truth = [true, false];
const revision = 7;
const version = 19;
const ownerGeneration = 13;
const currentOwner = "current owner";
const otherOwner = "other owner";
const currentControl = "original control";
const otherControl = "changed control";
const controls: AdmissionEvent[] = [
  ...fences.map((reason) => ({ type: "invalidate" as const, reason })),
  { type: "directory", binding: "missing" },
  { type: "directory", binding: "changed" },
  { type: "transport-lost" },
  { type: "stream-ready" },
  { type: "verified" },
  { type: "verified", waitForStream: true },
];

type ModelEffect = Omit<SendAdmission, "version"> & { resetsPermit: boolean };

// Decide which evidence has authority to change the permit. Presentation-only
// reads may withhold a permit, and never grant one. Live evidence by itself
// cannot dismiss a hard fence, even when it carries a fresh positive answer.
function decide(state: SendAdmission, event: AdmissionEvent): ModelEffect {
  const keep = {
    fence: state.fence,
    live: state.live,
    ownerGeneration: state.ownerGeneration,
    transportLost: state.transportLost,
    waitingForStream: state.waitingForStream,
    resetsPermit: false,
  };
  const block = (reason: AdmissionFence) => ({
    ...keep,
    fence: state.fence === "unlisted" ? "unlisted" : reason,
    waitingForStream: false,
    resetsPermit: true,
  });
  if (event.type === "directory") {
    const fence = event.binding === "missing" ? "unlisted" : "workspace";
    return {
      ...block(fence),
      fence,
      live: undefined,
      ownerGeneration: (state.ownerGeneration ?? 0) + 1,
    };
  }
  if (event.type === "invalidate") return block(event.reason);
  if (event.type === "transport-lost")
    return {
      ...keep,
      transportLost: true,
      waitingForStream: false,
      resetsPermit: !state.transportLost,
    };
  if (event.type === "stream-ready")
    return {
      ...keep,
      fence: state.waitingForStream ? undefined : state.fence,
      transportLost: false,
      waitingForStream: false,
    };
  if (event.type === "verified") {
    if (!state.live || state.fence === "unlisted") return keep;
    if (event.waitForStream) return { ...keep, waitingForStream: true };
    if (state.transportLost) return { ...keep, waitingForStream: false };
    return { ...keep, fence: undefined, waitingForStream: false };
  }

  if (event.currentOwnerGeneration === false) return keep;
  const { evidence, publish, started } = event;
  const { live: last } = state;
  const sameOwner = last?.owner === evidence.owner;
  const ownerReplaced = !!last && !sameOwner;
  const orderedStream = evidence.source === "stream";
  if (ownerReplaced) {
    const isKnownFormerOwner = !orderedStream && started?.owner === evidence.owner;
    if (isKnownFormerOwner) return keep;
    const ownerProof = orderedStream || (publish && last?.owner === started?.owner);
    if (!ownerProof) return block("inconsistent");
  }

  const readDenied = evidence.source === "read" && !evidence.permitted;
  const followsDenial = started === last || (orderedStream && last?.source === "stream");
  if (sameOwner && last && evidence.revision !== null) {
    if (last.revision === null) {
      // A numbered denial cannot lower an unversioned floor either. A late
      // grant of the same numbered revision could otherwise overtake it.
      if (!followsDenial) return keep;
    } else {
      const order = Math.sign(evidence.revision - last.revision);
      if (order === -1) return readDenied && started === last ? block("inconsistent") : keep;
      if (order === 0 && evidence.permitted && !last.permitted && !followsDenial) return keep;
    }
  }
  if (!publish && !readDenied) return keep;

  const revokesCurrent =
    last?.permitted === true && (!evidence.permitted || last.control !== evidence.control);
  const resetsPermit = ownerReplaced || revokesCurrent;
  return {
    ...keep,
    live: evidence,
    ownerGeneration: ownerReplaced ? (state.ownerGeneration ?? 0) + 1 : state.ownerGeneration,
    waitingForStream: !resetsPermit && state.waitingForStream,
    resetsPermit,
  };
}

function projectedPhase(state: Omit<SendAdmission, "version">) {
  if (state.fence) return state.fence;
  if (state.transportLost) return "disconnected";
  return state.live ? (state.live.permitted ? "allowed" : "denied") : "unverified";
}

function representative(effect: ModelEffect): SendAdmission {
  // Owner labels, control identity and numeric revisions matter only in
  // relation to a new observation. Keep one representative per equivalence
  // class, and enumerate all of those relations anew at each outgoing edge.
  // Both counters are normalized here and checked as deltas on every edge.
  return {
    fence: effect.fence,
    ownerGeneration,
    transportLost: effect.transportLost || undefined,
    waitingForStream: effect.waitingForStream || undefined,
    live: effect.live && {
      ...effect.live,
      owner: currentOwner,
      revision: effect.live.revision === null ? null : revision,
      control: currentControl,
    },
    version,
  };
}

function* events(last?: LiveAdmissionEvidence): Iterable<AdmissionEvent> {
  yield* controls;
  const owners = last ? [currentOwner, otherOwner] : [currentOwner];
  // An unversioned observation can only deny. Ordinary numbers are grouped
  // by their relation to the current floor, independent of the actual value.
  const revisions =
    last && last.revision !== null
      ? [revision - 1, revision, revision + 1, null]
      : [revision, null];
  const semantics = last ? [currentControl, otherControl] : [currentControl];
  const witnesses = last
    ? [undefined, last, { ...last }, { ...last, owner: otherOwner }]
    : [undefined];
  for (const source of sources)
    for (const owner of owners)
      for (const revision of revisions)
        for (const control of semantics)
          for (const permitted of revision === null ? [false] : truth)
            for (const publish of truth)
              for (const started of witnesses)
                for (const currentOwnerGeneration of truth)
                  yield {
                    type: "live",
                    evidence: { owner, revision, control, source, permitted },
                    publish,
                    started,
                    currentOwnerGeneration,
                  };
}

function explain(state: SendAdmission, event: AdmissionEvent) {
  const proof = event.type === "live" && event.started === state.live && state.live !== undefined;
  return JSON.stringify({ state, event, observesCurrentEvidence: proof });
}

it("exhausts all reachable send-admission transitions and revokes only the applicable permits", () => {
  const pending: SendAdmission[] = [representative({ resetsPermit: false })];
  const seen = new Set([JSON.stringify(pending[0])]);
  let edgeCount = 0;
  for (let index = 0; index < pending.length; index++) {
    const state = pending[index]!;
    const heldSend = projectedPhase(state) === "allowed";
    for (const event of events(state.live)) {
      edgeCount++;
      const expected = decide(state, event);
      const actual = reduceSendAdmission(state, event);
      const detail = () => explain(state, event);
      if (actual.live !== expected.live) assert.fail(`published wrong evidence: ${detail()}`);
      if (actual.fence !== expected.fence) assert.fail(`wrong fence: ${detail()}`);
      if (!!actual.transportLost !== !!expected.transportLost)
        assert.fail(`transport evidence disagrees: ${detail()}`);
      if (!!actual.waitingForStream !== !!expected.waitingForStream)
        assert.fail(`read proof qualified for the wrong stream: ${detail()}`);
      if (actual.version - state.version !== Number(expected.resetsPermit))
        assert.fail(`existing permit has wrong generation: ${detail()}`);
      const beforeOwner = state.ownerGeneration ?? 0;
      if (
        (actual.ownerGeneration ?? 0) - beforeOwner !==
        (expected.ownerGeneration ?? 0) - beforeOwner
      )
        assert.fail(`wrong owner generation: ${detail()}`);

      // This is the version captured before an asynchronous action began.
      // Scope checks live outside this reducer, while an observed invalidation
      // here must retire the old permit even after a subsequent verification.
      const newPhase = sendAdmissionPhase(actual);
      const expectedPhase = projectedPhase(expected);
      if (newPhase !== expectedPhase) assert.fail(`wrong admission phase: ${detail()}`);
      const permitsOriginalSend =
        heldSend && newPhase === "allowed" && actual.version === state.version;
      if (
        permitsOriginalSend !== (heldSend && expectedPhase === "allowed" && !expected.resetsPermit)
      )
        assert.fail(`original write permit survived its revocation: ${detail()}`);
      const next = representative(expected);
      const key = JSON.stringify(next);
      if (!seen.has(key)) {
        seen.add(key);
        pending.push(next);
      }
    }
  }
  expect({ states: seen.size, edges: edgeCount }).toEqual({ states: 210, edges: 218166 });
});

it("requires new proof after absence and does not reuse a pre-fence send on recovery", () => {
  const before = {
    owner: currentOwner,
    revision,
    permitted: true,
    control: currentControl,
    source: "stream" as const,
  };
  const discovered = reduceSendAdmission(
    { version },
    { type: "live", evidence: before, publish: true },
  );
  const absent = reduceSendAdmission(discovered, { type: "directory", binding: "missing" });
  const late = reduceSendAdmission(absent, { type: "live", evidence: before, publish: true });
  expect(sendAdmissionPhase(reduceSendAdmission(late, { type: "verified" }))).toBe("unlisted");

  const newBinding = reduceSendAdmission(late, { type: "directory", binding: "changed" });
  expect(sendAdmissionPhase(reduceSendAdmission(newBinding, { type: "verified" }))).toBe(
    "workspace",
  );
  const replacement = { ...before, owner: otherOwner, revision: 1 };
  const seen = reduceSendAdmission(newBinding, {
    type: "live",
    evidence: replacement,
    publish: true,
  });
  expect(sendAdmissionPhase(seen)).toBe("workspace");
  const recovered = reduceSendAdmission(seen, { type: "verified" });
  expect(sendAdmissionPhase(recovered)).toBe("allowed");
  expect(recovered.version).toBe(discovered.version + 2);
});

it("pairs the current read and stream before reviving admission, in either order", () => {
  const live = {
    owner: currentOwner,
    revision,
    permitted: true,
    control: currentControl,
    source: "read" as const,
  };
  const original = { live, version };
  const busy = reduceSendAdmission(original, { type: "invalidate", reason: "busy" });
  const disconnected = reduceSendAdmission(busy, { type: "transport-lost" });
  const pending = reduceSendAdmission(disconnected, { type: "verified", waitForStream: true });
  expect(sendAdmissionPhase(pending)).toBe("busy");
  expect(reduceSendAdmission(disconnected, { type: "transport-lost" }).version).toBe(
    disconnected.version,
  );
  expect(sendAdmissionPhase(reduceSendAdmission(disconnected, { type: "verified" }))).toBe("busy");

  const recoveredAfterRead = reduceSendAdmission(pending, { type: "stream-ready" });
  const connected = reduceSendAdmission(disconnected, { type: "stream-ready" });
  expect(sendAdmissionPhase(connected)).toBe("busy");
  const recoveredAfterStream = reduceSendAdmission(connected, { type: "verified" });
  expect(sendAdmissionPhase(recoveredAfterRead)).toBe("allowed");
  expect(sendAdmissionPhase(recoveredAfterStream)).toBe("allowed");
  expect(recoveredAfterRead.version).toBe(version + 2);
  expect(recoveredAfterStream.version).toBe(recoveredAfterRead.version);

  const lostAgain = reduceSendAdmission(pending, { type: "transport-lost" });
  expect(lostAgain.version).toBe(disconnected.version);
  expect(sendAdmissionPhase(reduceSendAdmission(lostAgain, { type: "stream-ready" }))).toBe("busy");

  const revoked = reduceSendAdmission(pending, { type: "invalidate", reason: "authority" });
  expect(sendAdmissionPhase(reduceSendAdmission(revoked, { type: "stream-ready" }))).toBe(
    "authority",
  );
});

it("keeps an unversioned denial until a proven successor replaces its floor", () => {
  const previous: LiveAdmissionEvidence = {
    owner: currentOwner,
    revision,
    permitted: true,
    control: currentControl,
    source: "stream",
  };
  const initial = { live: previous, version };
  const floor = { ...previous, revision: null, permitted: false, source: "read" as const };
  const restricted = reduceSendAdmission(initial, {
    type: "live",
    evidence: floor,
    started: previous,
    publish: false,
  });
  expect(sendAdmissionPhase(restricted)).toBe("denied");
  expect(restricted.version).toBe(version + 1);

  const unorderedDenial = { ...floor, revision: revision + 1, source: "stream" as const };
  const stale = reduceSendAdmission(restricted, {
    type: "live",
    evidence: unorderedDenial,
    publish: true,
  });
  expect(stale.live).toBe(floor);
  const positive = { ...previous, revision: revision + 2, source: "read" as const };
  expect(
    sendAdmissionPhase(
      reduceSendAdmission(stale, {
        type: "live",
        evidence: positive,
        started: previous,
        publish: true,
      }),
    ),
  ).toBe("denied");
  expect(
    sendAdmissionPhase(
      reduceSendAdmission(stale, {
        type: "live",
        evidence: positive,
        started: floor,
        publish: true,
      }),
    ),
  ).toBe("allowed");
});

it("retires the original read when the same owner label returns after a replacement", () => {
  const first: LiveAdmissionEvidence = {
    owner: currentOwner,
    revision,
    permitted: true,
    control: currentControl,
    source: "stream",
  };
  const replaced = reduceSendAdmission(
    { version, live: first },
    { type: "live", evidence: { ...first, owner: otherOwner, revision: 0 }, publish: true },
  );
  const returned = reduceSendAdmission(replaced, {
    type: "live",
    evidence: { ...first, permitted: false, revision: 1 },
    publish: true,
  });
  expect(returned.ownerGeneration).toBe(2);
  const oldRead = reduceSendAdmission(returned, {
    type: "live",
    evidence: { ...first, source: "read" },
    started: first,
    currentOwnerGeneration: false,
    publish: true,
  });
  expect(oldRead).toBe(returned);
  expect(sendAdmissionPhase(oldRead)).toBe("denied");
});

const live: Live = {
  sessionId: "session",
  status: "idle",
  revision,
  approvals: [],
  sendEnabled: true,
  runtimeBootId: "runtime",
  executionMode: "codex-managed",
  execution: { owner: "agentkib", observed: true, confidence: "live" },
  connectionGeneration: "connection",
  executionLocation: "agentkib",
  sendScope: { workspaceId: "workspace", runtimeBootId: "runtime", bindingId: "binding" },
};

it.each(["stream", "read"] as const)(
  "withdraws the old permit on current unsupported revision zero from %s",
  (source) => {
    const previous = liveAdmissionEvidence(live, "stream");
    const viewOnly = liveAdmissionEvidence(
      {
        ...live,
        status: "unsupported",
        reason: "session-read-only",
        revision: 0,
        sendEnabled: false,
      },
      source,
      true,
    );
    expect(viewOnly).toMatchObject({ revision: null, permitted: false });
    const result = reduceSendAdmission(
      { live: previous, version },
      { type: "live", evidence: viewOnly, started: previous, publish: true },
    );
    expect(result.live).toBe(viewOnly);
    expect(sendAdmissionPhase(result)).toBe("denied");
    expect(result.version).toBe(version + 1);
  },
);

it.each(["codex-managed", "claude-managed", "acp-managed", "devin-print", "dsh-follower"] as const)(
  "preserves the initial writable revision zero for %s",
  (executionMode) => {
    const starting = liveAdmissionEvidence({ ...live, executionMode, revision: 0 }, "stream", true);
    expect(starting).toMatchObject({ revision: 0, permitted: true });
  },
);

it("does not prefer an uncorroborated zero denial", () => {
  const previous = liveAdmissionEvidence(live, "stream");
  const stale = liveAdmissionEvidence(
    { ...live, status: "unsupported", revision: 0, sendEnabled: false },
    "stream",
  );
  const accepted = { live: previous, version };
  expect(stale.revision).toBe(0);
  expect(reduceSendAdmission(accepted, { type: "live", evidence: stale, publish: true })).toBe(
    accepted,
  );
});

it.each([
  null,
  undefined,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  -1,
  1.5,
  Number.MAX_SAFE_INTEGER + 1,
])("normalizes revision %s to a non-authorizing unknown floor", (candidate) => {
  const observation = liveAdmissionEvidence(
    { ...live, revision: candidate as Live["revision"] },
    "read",
  );
  expect(observation).toMatchObject({ revision: null, permitted: false });
});

it.each([
  ["runtime", { runtimeBootId: "new runtime" }],
  ["execution mode", { executionMode: "codex-follower" }],
  ["execution owner", { execution: { ...live.execution!, owner: "terminal" } }],
  ["connection generation", { connectionGeneration: "new connection" }],
  ["execution location", { executionLocation: "terminal" }],
  ["send binding", { sendScope: { ...live.sendScope!, bindingId: "new binding" } }],
] as const)("does not order revisions across a replacement %s", (_, changed) => {
  const old = liveAdmissionEvidence(live, "stream");
  const replacement = liveAdmissionEvidence(
    { ...live, ...changed, revision: revision - 1 },
    "stream",
  );
  expect(replacement.owner).not.toBe(old.owner);
  const result = reduceSendAdmission(
    { live: old, version },
    { type: "live", evidence: replacement, publish: true },
  );
  expect(result.live).toBe(replacement);
  expect(result.version).toBe(version + 1);
});

it.each([
  ["host denies send", { sendEnabled: false }],
  ["compaction started", { activity: "compacting" }],
  ["turn is being cancelled", { cancelling: true }],
] as const)("withdraws the permit when %s", (_, changed) => {
  expect(liveAdmissionEvidence({ ...live, ...changed }, "read").permitted).toBe(false);
});

it.each([
  ["status", { status: "running" }],
  ["turn", { turnId: "new turn" }],
  ["ownership reason", { ownershipReason: "write-locked" }],
] as const)("includes %s in the control transition", (_, changed) => {
  const previous = liveAdmissionEvidence(live, "stream");
  const evidence = liveAdmissionEvidence({ ...live, ...changed }, "read");
  expect(evidence.owner).toBe(previous.owner);
  expect(evidence.control).not.toBe(previous.control);
  expect(
    reduceSendAdmission({ live: previous, version }, { type: "live", evidence, publish: true })
      .version,
  ).toBe(version + 1);
});
