// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ACP_SEND_QUEUE_CAPABILITY,
  REMOTE_CAPABILITIES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_ROUTE,
} from "@agentkib/runtime-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebAccessService } from "./service";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function fixture(serialQueueSupported = true) {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-serial-send-route-"));
  const sessionId = "fixture-session";
  const workspace = { id: "fixture-workspace", path: root, name: "Fixture" };
  const snapshot = {
    runtimeBootId: "fixture-runtime",
    revision: 1,
    executionMode: "devin-print",
    workspaceId: workspace.id,
    status: "idle",
    sendEnabled: true,
  };
  let receipt: Record<string, unknown> | undefined;
  const send = vi.fn((request: Record<string, unknown>) => ({
    accepted: true,
    requestId: request.requestId,
    ...(request.allowQueue === true && {
      status: "queued",
      queuedSubmission: { id: request.requestId },
    }),
  }));
  const web = new WebAccessService({
    dataDir: root,
    staticDir: root,
    verifiedExperimental: true,
    scopeRuntime: () => ({
      boot: snapshot.runtimeBootId,
      capabilities: [
        REMOTE_CAPABILITIES.access.sendQueueVersion,
        ...(serialQueueSupported ? [ACP_SEND_QUEUE_CAPABILITY] : []),
      ],
    }),
    workspaceRequest: async () => [workspace],
    receiptRequest: async ({ requestId, deviceId }) =>
      receipt?.requestId === requestId && deviceId === "desktop-local"
        ? receipt
        : { found: false, requestId },
    sessionRequest: async ({ host: { request } }) => {
      if (request.operation === "live") return snapshot;
      if (request.operation === "send") return send(request);
      throw new Error(`Unexpected fixture operation ${request.operation}`);
    },
  });
  vi.spyOn(web, "catalogSession").mockResolvedValue({
    id: sessionId,
    agent: "devin",
    workspace_id: workspace.id,
    workspaceRegistered: true,
  });
  cleanups.push(async () => {
    await web.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  const body = {
    bootId: web.bootId,
    sessionId,
    requestId: randomUUID(),
    expectedRevision: snapshot.revision,
    text: "Fixture input",
  };
  const post = (fields: Record<string, unknown> = {}) =>
    web.localRequest(REMOTE_ROUTE.send, { ...body, ...fields });
  return {
    body,
    post,
    send,
    setReceipt: (value: Record<string, unknown>) => {
      receipt = {
        found: true,
        requestId: body.requestId,
        sessionId,
        operation: "send",
        executionMode: snapshot.executionMode,
        ...value,
      };
    },
    updateLive: (fields: Partial<typeof snapshot>) => {
      Object.assign(snapshot, fields);
    },
  };
}

describe("serial send route", () => {
  it("proves that a Devin send from the previously idle revision never dispatches", async () => {
    const f = fixture();
    f.updateLive({
      revision: f.body.expectedRevision + 1,
      status: "running",
      sendEnabled: false,
    });
    expect(await f.post({ allowQueue: true })).toMatchObject({
      status: 409,
      body: { error: "stale_state", controlOutcome: "not-dispatched" },
    });
    expect(f.send).not.toHaveBeenCalled();
  });

  it("forwards the negotiated opt-in even when the runner is already busy", async () => {
    const f = fixture();
    f.updateLive({ status: "running", sendEnabled: false });
    expect(await f.post({ allowQueue: true })).toMatchObject({
      status: 200,
      body: { accepted: true, status: "queued", requestId: f.body.requestId },
    });
    expect(f.send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        operation: "send",
        sessionId: f.body.sessionId,
        requestId: f.body.requestId,
        allowQueue: true,
      }),
    );
  });

  it.each([
    { description: "the client omits the opt-in", supported: true, fields: {} },
    {
      description: "the runtime lacks the serial queue capability",
      supported: false,
      fields: { allowQueue: true },
    },
  ])("omits allowQueue when $description", async ({ supported, fields }) => {
    const f = fixture(supported);
    expect(await f.post(fields)).toMatchObject({ status: 200, body: { accepted: true } });
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls[0][0]).not.toHaveProperty("allowQueue");
  });

  it("replays a queued send with its original revision when new sends are unavailable", async () => {
    const f = fixture();
    const optIn = { allowQueue: true };
    const original = await f.post(optIn);
    expect(original).toMatchObject({ status: 200, body: { accepted: true, status: "queued" } });
    f.setReceipt({ status: "accepted", ack: original.body });
    f.updateLive({ revision: f.body.expectedRevision + 1, sendEnabled: false });
    expect(await f.post(optIn)).toEqual(original);
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.send.mock.calls[1]).toEqual(f.send.mock.calls[0]);
  });

  it.each([
    { description: "the send receipt is not queued", receipt: { ack: { accepted: true } } },
    { description: "the receipt is for another session", receipt: { sessionId: "other-session" } },
    { description: "the receipt is for another operation", receipt: { operation: "queue-add" } },
    {
      description: "the receipt is for a different execution mode",
      receipt: { executionMode: "codex-managed" },
    },
  ])("refuses a duplicate when $description", async ({ receipt }) => {
    const f = fixture();
    const optIn = { allowQueue: true };
    const original = await f.post(optIn);
    expect(original).toMatchObject({ status: 200, body: { accepted: true, status: "queued" } });
    f.setReceipt({ status: "accepted", ack: original.body, ...receipt });
    expect(await f.post(optIn)).toMatchObject({
      status: REMOTE_ERROR_CONTRACT.duplicateRequest.http.status,
      body: { error: REMOTE_ERROR_CONTRACT.duplicateRequest.code },
    });
    expect(f.send).toHaveBeenCalledTimes(1);
  });
});
