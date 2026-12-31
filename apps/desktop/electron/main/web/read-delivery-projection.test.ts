import type { ReadDeliverySource } from "@agentkib/backend/read-delivery-ipc";
import { expect, it } from "vitest";
import { proveReadProjection } from "./read-delivery-projection";

const sessionId = "fixture-session";
const workspaceId = "fixture-workspace";
const queueTarget = { sessionId, role: "queue" } as const;
const ownerWaitTarget = { sessionId, role: "owner-wait" } as const;
const capabilityTarget = { sessionId, role: "capabilities" } as const;
const row = { id: "queued", text: "Keep /workspace/file.md in the example", hasAttachments: false };

function source(kind: ReadDeliverySource["kind"]): ReadDeliverySource {
  return { sessionId, workspaceId, kind, directories: [], storage: [] };
}

it("keeps legitimate user text and derives the partial claim from the proven source and page", () => {
  const observed = {
    sessionId,
    data: [{ id: row.id, input: [{ type: "text", text: row.text }] }],
    complete: false,
  };
  const projection = proveReadProjection(
    { sessionId, data: [row] },
    observed,
    source("partial"),
    queueTarget,
  );
  expect(projection).toEqual({
    claims: { list: false, partialList: true, capabilities: false, limitedCapabilities: false },
    projectionConsistent: true,
    disclosureSafe: true,
  });
  expect(
    proveReadProjection(
      { sessionId, data: [row] },
      { ...observed, complete: true },
      source("partial"),
      queueTarget,
    ).projectionConsistent,
  ).toBe(false);
});

it("rejects data and fields unrelated to the observed list", () => {
  const observed = { sessionId, data: [{ id: row.id, input: [{ type: "text", text: row.text }] }] };
  expect(
    proveReadProjection(
      { sessionId, data: [row], paused: true },
      observed,
      source("registered"),
      queueTarget,
    ).projectionConsistent,
  ).toBe(false);
  expect(
    proveReadProjection(
      { sessionId, data: [{ ...row, text: "different body for the same ID" }] },
      observed,
      source("registered"),
      queueTarget,
    ).projectionConsistent,
  ).toBe(false);
  expect(
    proveReadProjection(
      { sessionId, data: [{ ...row, ownerWaitDeviceId: "unpublished" }] },
      observed,
      source("registered"),
      queueTarget,
    ).disclosureSafe,
  ).toBe(false);
});

it("preserves the observed archive and never promotes its discard grant", () => {
  const archived = {
    ...row,
    archived: true,
    actions: { delete: { available: false } },
  };
  const observed = {
    sessionId,
    data: [
      {
        id: row.id,
        archived: true,
        input: [{ type: "text", text: row.text }],
        actions: archived.actions,
      },
    ],
  };
  const projection = (item: object) =>
    proveReadProjection({ sessionId, data: [item] }, observed, source("registered"), queueTarget);
  expect(projection(archived)).toMatchObject({ disclosureSafe: true, projectionConsistent: true });
  expect(projection(row).projectionConsistent).toBe(false);
  expect(
    projection({ ...archived, actions: { delete: { available: true } } }).projectionConsistent,
  ).toBe(false);
  expect(projection({ ...archived, deviceId: "private" }).disclosureSafe).toBe(false);
});

it.each([
  { kind: "registered", paused: true, requiresResume: false, reason: "cancelled" },
  {
    kind: "registered",
    paused: false,
    requiresResume: true,
    reason: "restart-confirmation-required",
  },
  { kind: "partial", paused: true, requiresResume: true, reason: "authorization-changed" },
] as const)(
  "binds $reason to the observed $kind pause, including omission or substitution",
  ({ kind, paused, requiresResume, reason }) => {
    const observed = {
      sessionId,
      data: [{ id: row.id, input: [{ type: "text", text: row.text }] }],
      complete: kind !== "partial",
      paused,
      requiresResume,
      reason,
    };
    const body = { sessionId, data: [row], paused, requiresResume };
    const prove = (view: object) => proveReadProjection(view, observed, source(kind), queueTarget);
    expect(prove({ ...body, reason })).toMatchObject({
      disclosureSafe: true,
      projectionConsistent: true,
    });
    expect(prove(body)).toMatchObject({ disclosureSafe: true, projectionConsistent: false });
    expect(prove({ ...body, reason: "user-paused" })).toMatchObject({
      disclosureSafe: true,
      projectionConsistent: false,
    });
    expect(prove({ ...body, reason, paused: false, requiresResume: false })).toMatchObject({
      disclosureSafe: false,
    });
  },
);

it.each([
  { paused: true, reason: "unexpected-new-code" },
  { paused: true, reason: "/private/host/path" },
  { paused: false, reason: "cancelled" },
  { paused: true, reason: undefined },
] as const)("omits ineligible pause evidence $reason on a queue read", ({ paused, reason }) => {
  const observed = { sessionId, data: [], paused, reason };
  const body = { sessionId, data: [], paused };
  const proof = source("registered");
  expect(proveReadProjection(body, observed, proof, queueTarget)).toMatchObject({
    disclosureSafe: true,
    projectionConsistent: true,
  });
  if (reason !== undefined) {
    expect(proveReadProjection({ ...body, reason }, observed, proof, queueTarget)).toMatchObject({
      disclosureSafe: false,
      projectionConsistent: false,
    });
  }
});

it("keeps the LAN owner-wait page free of queue pause metadata", () => {
  const body = { sessionId, data: [] };
  const observed = { ...body, paused: true, requiresResume: true, reason: "user-paused" };
  const proof = source("registered");
  expect(proveReadProjection(body, observed, proof, ownerWaitTarget)).toMatchObject({
    disclosureSafe: true,
    projectionConsistent: true,
  });
  expect(proveReadProjection(observed, observed, proof, ownerWaitTarget)).toMatchObject({
    disclosureSafe: false,
    projectionConsistent: false,
  });
});

it("allows a limited capability only when the projected queue features are unavailable", () => {
  const projected = {
    sessionId,
    features: { "queue-list": { available: false, reason: "session-unavailable" } },
  };
  expect(
    proveReadProjection(projected, projected, source("limited-capabilities"), capabilityTarget),
  ).toEqual({
    claims: { list: false, partialList: false, capabilities: false, limitedCapabilities: true },
    projectionConsistent: true,
    disclosureSafe: true,
  });
  const unsupported = { ...projected, features: { "queue-list": { available: true } } };
  expect(
    proveReadProjection(unsupported, unsupported, source("limited-capabilities"), capabilityTarget)
      .projectionConsistent,
  ).toBe(false);
  expect(
    proveReadProjection(
      { ...projected, reason: "unrelated diagnostic text" },
      projected,
      source("limited-capabilities"),
      capabilityTarget,
    ).disclosureSafe,
  ).toBe(false);
});

it("accepts an explicitly unlocated runtime without weakening field or observation checks", () => {
  const observed = {
    sessionId,
    executionLocation: null,
    features: { "queue-list": { available: false, reason: "session-unavailable" } },
  };
  for (const kind of ["registered", "limited-capabilities"] as const) {
    expect(proveReadProjection(observed, observed, source(kind), capabilityTarget)).toMatchObject({
      projectionConsistent: true,
      disclosureSafe: true,
    });
    const changed = { ...observed, executionLocation: "external" };
    expect(proveReadProjection(changed, observed, source(kind), capabilityTarget)).toMatchObject({
      projectionConsistent: false,
      disclosureSafe: true,
    });
    const internal = { ...observed, executionLocation: "/fixture/internal" };
    expect(proveReadProjection(internal, internal, source(kind), capabilityTarget)).toMatchObject({
      disclosureSafe: false,
    });
    const invalid = { ...observed, status: null };
    expect(proveReadProjection(invalid, invalid, source(kind), capabilityTarget)).toMatchObject({
      disclosureSafe: false,
    });
  }
});

it("allows standalone delete only when the capability proof confirms independence", () => {
  const raw = {
    sessionId,
    features: { delete: { available: true }, "queue-delete": { available: true } },
  };
  const projected = proveReadProjection(raw, raw, source("registered"), capabilityTarget, {
    candidateId: "fixture-proof",
    decision: "independent",
  });
  expect(projected).toMatchObject({ projectionConsistent: true, disclosureSafe: true });
});

it.each(["protected", "unverified"] as const)(
  "rejects a projection that ignores a %s delete proof",
  (decision) => {
    const raw = {
      sessionId,
      features: { delete: { available: true }, "queue-delete": { available: true } },
    };
    const proof = { candidateId: "fixture-proof", decision };
    expect(
      proveReadProjection(raw, raw, source("registered"), capabilityTarget, proof),
    ).toMatchObject({
      projectionConsistent: false,
    });
    expect(
      proveReadProjection(
        {
          ...raw,
          features: {
            ...raw.features,
            delete: { available: false, reason: "permission_denied" },
          },
        },
        raw,
        source("registered"),
        capabilityTarget,
        proof,
      ),
    ).toMatchObject({
      projectionConsistent: true,
      disclosureSafe: true,
    });
  },
);
