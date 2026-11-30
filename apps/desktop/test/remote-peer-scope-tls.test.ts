// @vitest-environment node

import { REMOTE_ERROR_CODES, SESSION_COLLECTIONS } from "@agentkib/runtime-protocol";
import { expect, it, vi } from "vitest";
import { holdReply, message, peerFixture, workspaceId } from "./fixtures/remote-peer-tls";

it("shares registered history through the paired TLS connection and denies it after a collection move", async () => {
  const f = await peerFixture();
  await expect(f.catalog()).resolves.toMatchObject({
    sessions: [{ id: f.sessionId, workspace_id: workspaceId }],
  });
  await expect(f.history()).resolves.toMatchObject({ events: [{ content: message }] });
  await expect(f.history(101)).rejects.toHaveProperty("message", "REMOTE_LIMIT");
  const previous = f.versions.stamp();
  const indexGeneration = f.index.generation();

  f.moveToProjectless();
  expect(f.versions.stamp().attribution).toBeGreaterThan(previous.attribution);
  expect(f.index.generation()).toBe(indexGeneration);
  await expect(f.readers.resolve(f.sessionId)).resolves.toMatchObject({
    summary: { workspace_id: SESSION_COLLECTIONS.projectless },
  });
  await expect(f.catalog()).resolves.toMatchObject({ sessions: [] });
  await expect(f.history()).rejects.toHaveProperty("message", REMOTE_ERROR_CODES.historyReadFailed);
});

it("withholds a provider's history page when its workspace is removed before the service rechecks scope", async () => {
  const f = await peerFixture();
  const pageRead = Promise.withResolvers<void>();
  const sendPage = Promise.withResolvers<void>();
  const read = f.readers.events.bind(f.readers);
  vi.spyOn(f.readers, "events").mockImplementationOnce(async (input) => {
    const page = await read(input);
    expect(page.events).toMatchObject([{ content: message }]);
    pageRead.resolve();
    await sendPage.promise;
    return page;
  });
  const response = f.history().catch((error: unknown) => error);
  try {
    expect(await Promise.race([pageRead.promise.then(() => "read"), response])).toBe("read");
    const previous = f.versions.stamp();
    const indexGeneration = f.index.generation();
    f.store.workspaces.excludeWorkspace(workspaceId);
    expect(f.versions.stamp().registry).toBeGreaterThan(previous.registry);
    expect(f.index.generation()).toBe(indexGeneration);
  } finally {
    sendPage.resolve();
  }
  expect(await response).toMatchObject({ message: REMOTE_ERROR_CODES.historyReadFailed });
});

it.each(["history page", "history error"])(
  "rechecks scope at the TLS boundary after the service produced a %s",
  async (outcome) => {
    const f = await peerFixture();
    if (outcome === "history error") {
      vi.spyOn(f.readers, "events").mockRejectedValueOnce(
        new Error(REMOTE_ERROR_CODES.historyReadMissing),
      );
    }
    const gate = holdReply("events");
    const response = f.history().catch((error: unknown) => error);
    try {
      const settled = await Promise.race([gate.settled, response]);
      expect(settled).toMatchObject(
        outcome === "history page"
          ? { result: { events: [{ content: message }] } }
          : { error: { message: REMOTE_ERROR_CODES.historyReadMissing } },
      );
      f.store.workspaces.excludeWorkspace(workspaceId);
    } finally {
      gate.send();
    }
    expect(await response).toMatchObject({ message: REMOTE_ERROR_CODES.historyReadFailed });
  },
);

it("rechecks catalog scope at the TLS boundary after the service has returned the directory", async () => {
  const f = await peerFixture();
  const gate = holdReply("catalog");
  const response = f.catalog().catch((error: unknown) => error);
  try {
    expect(await Promise.race([gate.settled, response])).toMatchObject({
      result: { sessions: [{ id: f.sessionId, workspace_id: workspaceId }] },
    });
    f.moveToProjectless();
  } finally {
    gate.send();
  }
  expect(await response).toMatchObject({ message: "REMOTE_REQUEST_FAILED" });
});

it("rechecks an unchanged catalog version before the TLS reply", async () => {
  vi.spyOn(performance, "now").mockReturnValue(1_000);
  const f = await peerFixture();
  const { catalogVersion } = (await f.exchange({ op: "catalog", ifCatalogVersion: null })) as {
    catalogVersion: string;
  };
  expect(catalogVersion).toMatch(/^[a-f0-9]{64}$/);
  const gate = holdReply("catalog");
  const response = f.exchange({ op: "catalog", ifCatalogVersion: catalogVersion });
  // Install the rejection observation before releasing the reply.
  const checked = expect(response).rejects.toThrow(REMOTE_ERROR_CODES.catalogStaleDetail);
  try {
    expect(await Promise.race([gate.settled, response])).toEqual({
      result: { notModified: true, catalogVersion },
    });
    f.versions.attributionChanged();
  } finally {
    gate.send();
  }
  await checked;
});

it("returns a read-state conflict if scope changes after an applied update and before TLS writes", async () => {
  const state = {
    source: "agentkib" as const,
    status: "read" as const,
    freshness: "current" as const,
    version: "v2",
    firstUnread: null,
    latestResult: null,
  };
  const update = vi.fn(async () => state);
  const f = await peerFixture({
    readStates: { get: async () => state, update, project: (rows) => rows },
  });
  const gate = holdReply("read-state-update");
  const response = f
    .exchange({
      op: "read-state-update",
      session_id: f.sessionId,
      expectedVersion: "v1",
      seenResultId: null,
    })
    .catch((error: unknown) => error);
  try {
    expect(await Promise.race([gate.settled, response])).toMatchObject({
      result: { readState: state },
    });
    f.moveToProjectless();
  } finally {
    gate.send();
  }
  expect(await response).toMatchObject({ message: "REMOTE_READ_STATE_CONFLICT" });
  expect(update).toHaveBeenCalledTimes(1);
});
