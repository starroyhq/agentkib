import { PEER_RESPONSE_CAPABILITIES } from "@agentkib/runtime-protocol";
import { describe, expect, it } from "vitest";
import { requireRemoteRequest } from "./remote-validation";

describe("remote IPC allowlist", () => {
  it("accepts fixed operations and bounded opaque event IDs", () => {
    expect(
      requireRemoteRequest({ operation: "read-state", id: "host", sessionId: "opaque" }),
    ).toEqual({ operation: "read-state", id: "host", sessionId: "opaque" });
    expect(
      requireRemoteRequest({
        operation: "read-state-update",
        id: "host",
        sessionId: "opaque",
        expectedVersion: "version",
        seenResultId: null,
      }),
    ).toMatchObject({ expectedVersion: "version", seenResultId: null });
    expect(
      requireRemoteRequest({
        operation: "read-state-update",
        id: "host",
        sessionId: "opaque",
        expectedVersion: "version",
        seenResultId: "result",
        mark: "unread",
      }),
    ).toMatchObject({ expectedVersion: "version", seenResultId: "result", mark: "unread" });
    expect(requireRemoteRequest({ operation: "status" })).toEqual({ operation: "status" });
    expect(
      requireRemoteRequest({ operation: "events", id: "host", sessionId: "opaque", limit: 100 }),
    ).toMatchObject({ sessionId: "opaque", limit: 100 });
    expect(
      requireRemoteRequest({ operation: "pair", address: "192.168.1.9:39091", code: "01234567" }),
    ).toMatchObject({ code: "01234567" });
  });
  it("declares the packaged controller's capabilities only for negotiated reads", () => {
    expect(requireRemoteRequest({ operation: "catalog", id: "host" })).toEqual({
      operation: "catalog",
      id: "host",
      accepts: PEER_RESPONSE_CAPABILITIES,
      ifCatalogVersion: null,
    });
    expect(
      requireRemoteRequest({ operation: "events", id: "host", sessionId: "session" }),
    ).toHaveProperty("accepts", {
      ...PEER_RESPONSE_CAPABILITIES,
      eventKinds: [...PEER_RESPONSE_CAPABILITIES.eventKinds, "claude-update-summary"],
    });
    expect(requireRemoteRequest({ operation: "connect", id: "host" })).not.toHaveProperty(
      "accepts",
    );
    expect(() => requireRemoteRequest({ operation: "catalog", id: "host", accepts: {} })).toThrow(
      "Unexpected remote request field",
    );
  });

  it("passes the validated directory version to the runtime", () => {
    const base = { operation: "catalog", id: "host" };
    const catalogVersion = "ab".repeat(32);
    expect(requireRemoteRequest({ ...base, ifCatalogVersion: catalogVersion })).toMatchObject({
      ifCatalogVersion: catalogVersion,
    });
    expect(requireRemoteRequest({ ...base, ifCatalogVersion: null })).toHaveProperty(
      "ifCatalogVersion",
      null,
    );
  });

  it.each([
    { operation: "read-state", id: "host", sessionId: "opaque", readerScope: "other" },
    { operation: "read-state", id: "host", sessionId: "opaque", mark: "unread" },
    { operation: "read-state-update", id: "host", sessionId: "opaque", expectedVersion: "version" },
    {
      operation: "read-state-update",
      id: "host",
      sessionId: "opaque",
      expectedVersion: "version",
      seenResultId: 1,
    },
    {
      operation: "read-state-update",
      id: "host",
      sessionId: "opaque",
      expectedVersion: "version",
      seenResultId: null,
      mark: "toggle",
    },
    { operation: "workspace.scan" },
    { operation: "status", method: "shell.run" },
    { operation: "pair", address: "example.com:80", code: "12345678" },
    { operation: "pair", address: "192.168.1.2:0", code: "12345678" },
    { operation: "pair", address: "192.168.1.2:80", code: "1234" },
    { operation: "events", id: "host", sessionId: "session", path: "/private" },
    { operation: "events", id: "host", sessionId: "session", limit: 101 },
    { operation: "events", id: "host", sessionId: "session", cursor: "x".repeat(1025) },
    { operation: "events", id: "host", sessionId: "session", ifCatalogVersion: "a".repeat(64) },
    { operation: "catalog", id: "host", ifCatalogVersion: "a".repeat(63) + "\n" },
    { operation: "catalog", id: "host", ifCatalogVersion: "A".repeat(64) },
    { operation: "catalog", id: "host", ifCatalogVersion: "a".repeat(65) },
    { operation: "catalog", id: "host", ifCatalogVersion: 1 },
  ])("rejects unsafe or unsupported request %j", (input) => {
    expect(() => requireRemoteRequest(input)).toThrow(TypeError);
  });
});
