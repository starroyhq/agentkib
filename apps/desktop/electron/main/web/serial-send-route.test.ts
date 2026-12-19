// @vitest-environment node
import { randomUUID } from "node:crypto";
import type { QueuedUploadCustody } from "@agentkib/backend/queued-upload-custody";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  validateEmbeddedControl,
  type HostControlValidationCall,
} from "@agentkib/backend/session-control-validation";
import {
  ACP_SEND_QUEUE_CAPABILITY,
  REMOTE_CAPABILITIES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_ROUTE,
  type SessionAttachmentKinds,
} from "@agentkib/runtime-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebAccessService } from "./service";
import { projectClaudeCapabilities } from "./session-capability-projection";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function fixture(
  serialQueueSupported = true,
  queueKinds?: SessionAttachmentKinds,
  mode = "devin-print",
  uploadHandshake = true,
) {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-serial-send-route-"));
  const sessionId = "fixture-session";
  const workspace = { id: "fixture-workspace", path: root, name: "Fixture" };
  const snapshot = {
    runtimeBootId: "fixture-runtime",
    revision: 1,
    executionMode: mode,
    workspaceId: workspace.id,
    status: "idle",
    sendEnabled: true,
  };
  let receipt: Record<string, unknown> | undefined;
  let uploadCustody: QueuedUploadCustody[] = [];
  const itemId = randomUUID();
  const send = vi.fn((request: Record<string, unknown>): Record<string, unknown> => ({
    accepted: true,
    completed: false,
    sessionId,
    runtimeBootId: snapshot.runtimeBootId,
    requestId: request.requestId,
    ...(request.allowQueue === true && { status: "queued" }),
    ...((request.allowQueue === true || request.operation === "queue-add") && {
      controlOutcome: "accepted",
      queuedSubmission: {
        id: request.operation === "send" ? request.requestId : itemId,
        clientUserMessageId: request.requestId,
      },
    }),
  }));
  const web = new WebAccessService({
    dataDir: root,
    readQueuedUploadCustody: () => uploadCustody,
    staticDir: root,
    verifiedExperimental: true,
    verifiedDevinManaged: true,
    verifiedAntigravityManaged: true,
    scopeRuntime: () => ({
      boot: snapshot.runtimeBootId,
      capabilities: [
        REMOTE_CAPABILITIES.access.sendQueueVersion,
        ...(uploadHandshake ? ["acp-queued-attachments-v1"] : []),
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
      if (request.operation === "provider-validate-control")
        return validateEmbeddedControl(request.call as HostControlValidationCall);
      if (request.operation === "capabilities")
        return {
          executionMode: snapshot.executionMode,
          features: {
            attachments: { available: true, attachmentKinds: { image: true, files: true } },
            "queue-add": {
              available: true,
              attachmentKinds:
                !uploadHandshake || request.queueAttachmentVersion === 1 ? queueKinds : undefined,
            },
            "queue-delete": { available: true },
          },
        };
      if (request.operation === "queue-list") return { data: [{ id: itemId, status: "pending" }] };
      if (
        request.operation === "send" ||
        request.operation === "queue-add" ||
        request.operation === "queue-delete"
      )
        return send(request);
      throw new Error(`Unexpected fixture operation ${request.operation}`);
    },
  });
  vi.spyOn(web, "catalogSession").mockResolvedValue({
    id: sessionId,
    agent: mode === "acp-managed" ? "antigravity" : "devin",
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
  const add = (fields: Record<string, unknown> = {}) =>
    web.localRequest("/managed/action", { ...body, operation: "queue-add", ...fields });
  const upload = async () => {
    const uploaded = await web.localRequest(
      `/attachments?sessionId=${sessionId}&name=note.txt&mime=text%2Fplain`,
      undefined,
      Buffer.from("draft"),
    );
    expect(uploaded.status).toBe(201);
    const { id, name, mime, size, version } = uploaded.body as NonNullable<
      QueuedUploadCustody["files"]
    >[number];
    return {
      id,
      name,
      mime,
      size,
      version,
      remove: () =>
        web.localRequest(REMOTE_ROUTE.attachmentsDelete, { sessionId, attachmentId: id, version }),
    };
  };
  return {
    body,
    itemId,
    web,
    post,
    add,
    upload,
    send,
    proveCompletedUpload: (files: NonNullable<QueuedUploadCustody["files"]>) => {
      uploadCustody = [
        {
          deviceId: "desktop-local",
          sessionId,
          requestId: body.requestId,
          status: "completed",
          turnId: "actual-turn",
          files,
        },
      ];
    },
    setReceipt: (value: Record<string, unknown>) => {
      receipt = {
        found: true,
        requestId: body.requestId,
        sessionId,
        operation: "send",
        expectedRevision: value.operation === "queue-add" ? null : snapshot.revision,
        runtimeBootId: snapshot.runtimeBootId,
        executionMode: mode === "acp-managed" ? "antigravity-acp-managed" : mode,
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

  it("projects only queue kinds permitted for both upload and this device", () => {
    const f = fixture();
    const device = f.web.grant("desktop-local");
    const project = (attachments: boolean, upload?: SessionAttachmentKinds) =>
      projectClaudeCapabilities(
        {
          executionMode: "devin-print",
          features: {
            attachments: { available: true, attachmentKinds: upload },
            "queue-add": { available: true, attachmentKinds: { image: true, files: true } },
          },
        },
        { ...device, attachments },
        {
          lan: false,
          controlsEnabled: true,
          fullAccess: true,
          supportsQueuedUploads: f.web.supportsQueuedUploads,
        },
        true,
      ).features["queue-add"];
    expect(project(true, { image: false, files: true })).toEqual({
      available: true,
      attachmentKinds: { image: false, files: true },
    });
    expect(project(false, { image: true, files: true })).toEqual({ available: true });
    expect(project(true)).toEqual({ available: true });
  });

  it.each(["send", "queue-add"])(
    "requires a separate upload handshake for %s",
    async (operation) => {
      const f = fixture(true, { image: false, files: true }, "devin-print", false);
      f.updateLive({ status: "running", sendEnabled: false });
      const { id, remove } = await f.upload();
      const submit = operation === "send" ? f.post : f.add;
      expect(await submit({ attachmentIds: [id], allowQueue: true })).toMatchObject({
        status: 409,
      });
      expect(f.send).not.toHaveBeenCalled();
      expect(await remove()).toMatchObject({ status: 200 });
    },
  );

  it.each(["send", "queue-add"])("binds %s replay to upload order", async (operation) => {
    const f = fixture(true, { image: false, files: true });
    f.updateLive({ status: "running", sendEnabled: false });
    const ids = [(await f.upload()).id, (await f.upload()).id];
    const submit = (attachmentIds: string[]) =>
      (operation === "send" ? f.post : f.add)({ attachmentIds, allowQueue: true });
    const first = await submit(ids);
    expect(first.status).toBe(200);
    f.setReceipt({
      operation,
      ack: first.body,
      status: "accepted",
      publicInputHash: f.send.mock.calls[0][0].publicInputHash,
    });
    expect((await submit([...ids].reverse())).status).toBe(409);
    expect(f.send).toHaveBeenCalledOnce();
  });

  it.each(["send", "queue-add"])(
    "queues an attachment-only %s and rejects mixed missing files as a unit",
    async (operation) => {
      const f = fixture(true, { image: false, files: true });
      f.updateLive({ status: "running", sendEnabled: false });
      const { id } = await f.upload();
      const submit = operation === "send" ? f.post : f.add;
      expect(
        await submit({
          requestId: randomUUID(),
          allowQueue: true,
          attachmentIds: [id, randomUUID()],
        }),
      ).toMatchObject({
        status: 404,
        body: { error: "attachment_not_found", controlOutcome: "not-dispatched" },
      });
      expect(await f.web.attachmentStore.pendingRequests(f.body.sessionId)).toEqual([]);
      expect(await submit({ text: "", allowQueue: true, attachmentIds: [id] })).toMatchObject({
        status: 200,
      });
      expect(f.send).toHaveBeenCalledOnce();
      expect(f.send.mock.calls[0][0]).toMatchObject({ input: [{ type: "acpAttachment", id }] });
      expect(f.send.mock.calls[0][0]).not.toHaveProperty("text");
    },
  );

  it.each([
    { name: "an older text-only queue", kinds: undefined },
    { name: "an image-only queue", kinds: { image: true, files: false } },
  ])("preserves the draft file on $name", async ({ kinds }) => {
    const f = fixture(true, kinds);
    f.updateLive({ status: "running", sendEnabled: false });
    const attachmentIds = [(await f.upload()).id];
    expect(await f.add({ requestId: randomUUID(), attachmentIds })).toMatchObject({
      status: 409,
      body: { controlOutcome: "not-dispatched" },
    });
    expect(await f.post({ allowQueue: true, attachmentIds })).toMatchObject({
      status: 409,
      body: { error: "attachments_unavailable", controlOutcome: "not-dispatched" },
    });
    expect(await f.web.attachmentStore.pendingRequests(f.body.sessionId)).toEqual([]);
    expect(f.send).not.toHaveBeenCalled();
    f.updateLive({ status: "idle", sendEnabled: true });
    expect(await f.post({ requestId: randomUUID(), attachmentIds })).toMatchObject({
      status: 200,
      body: { accepted: true },
    });
    expect(f.send).toHaveBeenCalledOnce();
  });

  it.each(
    ["devin-print", "acp-managed"].flatMap((mode) =>
      ["send", "queue-add"].map((operation) => ({ operation, mode })),
    ),
  )(
    "$mode pins the $operation attachment until confirmed and replays after deletion",
    async ({ operation, mode }) => {
      const f = fixture(true, { image: false, files: true }, mode);
      f.updateLive({ status: "running", sendEnabled: false });
      const { id, name, mime, size, version, remove } = await f.upload();
      const submit = (overrides: Record<string, unknown> = {}) =>
        (operation === "send" ? f.post : f.add)({
          allowQueue: true,
          attachmentIds: [id],
          ...overrides,
        });
      const original = await submit();
      expect(original).toMatchObject({
        status: 200,
        body: { accepted: true, queuedSubmission: { clientUserMessageId: f.body.requestId } },
      });
      const request = f.send.mock.calls[0][0];
      expect(request).toMatchObject({
        operation,
        input: [
          { type: "text", text: f.body.text },
          { type: "acpAttachment", id, name: "note.txt", mime: "text/plain" },
        ],
      });
      expect(request).not.toHaveProperty("text");
      const receipt = {
        status: "accepted",
        operation,
        ack: original.body,
        publicInputHash: request.publicInputHash,
      };
      f.setReceipt(receipt);
      expect(await f.web.attachmentStore.pendingRequests(f.body.sessionId)).toEqual([
        { deviceId: "desktop-local", requestId: f.body.requestId },
      ]);
      expect(await remove()).toMatchObject({ status: 409, body: { error: "attachment_in_use" } });
      f.setReceipt({ ...receipt, completionObserved: true });
      // A bare completion bit is not evidence of a native turn or a withdrawal.
      expect((await remove()).status).toBe(409);
      f.setReceipt({ ...receipt, turnId: "actual-turn", completionObserved: true });
      expect((await remove()).status).toBe(409);
      f.proveCompletedUpload([{ id, name, mime, size, version }]);
      f.setReceipt({ ...receipt, turnId: "different-turn", completionObserved: true });
      expect((await remove()).status).toBe(409);
      f.setReceipt({ ...receipt, turnId: "actual-turn", completionObserved: true });
      expect(await remove()).toMatchObject({ status: 200 });
      f.updateLive({ revision: 2 });
      expect(await submit()).toEqual(original);
      expect(await submit({ allowQueue: undefined })).toEqual(original);
      expect(await submit({ text: "Changed" })).toMatchObject({ status: 409 });
      expect(await submit({ attachmentIds: undefined })).toMatchObject({ status: 409 });
      expect(await submit({ expectedRevision: 2 })).toMatchObject({ status: 409 });
      expect(await submit({ attachmentIds: [randomUUID()] })).toMatchObject({ status: 409 });
      expect(f.send).toHaveBeenCalledOnce();
    },
  );

  it.each(["send", "queue-add"])(
    "stops %s if authorization changes during pinning",
    async (operation) => {
      const f = fixture(true, { image: false, files: true });
      f.updateLive({ status: "running", sendEnabled: false });
      const { id, remove } = await f.upload();
      const store = f.web.attachmentStore;
      const prepare = store.inputForAgent.bind(store);
      vi.spyOn(store, "inputForAgent").mockImplementationOnce(async (...args) => {
        const input = await prepare(...args);
        vi.spyOn(f.web, "grantStamp").mockReturnValue("changed");
        return input;
      });
      expect(
        await (operation === "send" ? f.post : f.add)({ allowQueue: true, attachmentIds: [id] }),
      ).toMatchObject({
        body: { error: "access_changed", controlOutcome: "not-dispatched" },
      });
      expect(f.send).not.toHaveBeenCalled();
      expect(await remove()).toMatchObject({ status: 200 });
    },
  );

  it.each(["send", "queue-add"])(
    "keeps uncertain %s uploads pinned across same-ID retries and cancellation",
    async (operation) => {
      const f = fixture(true, { image: false, files: true });
      f.updateLive({ status: "running", sendEnabled: false });
      const { id, remove } = await f.upload();
      const submit = operation === "send" ? f.post : f.add;
      const fields = { allowQueue: true, attachmentIds: [id] };
      const ack = {
        accepted: true,
        completed: false,
        requestId: f.body.requestId,
        sessionId: f.body.sessionId,
        runtimeBootId: "unrelated",
        status: "queued",
        queuedSubmission: { id: f.body.requestId },
      };
      f.send.mockReturnValueOnce(ack);
      expect(await submit(fields)).toMatchObject({ body: { controlOutcome: "unknown" } });
      // A fresh gateway loses its in-memory request set but retains its attachment bindings.
      f.web.requests.clear();
      expect(await submit(fields)).toMatchObject({ body: { controlOutcome: "unknown" } });
      f.web.requests.clear();
      expect(await submit({ allowQueue: true })).toMatchObject({
        body: { controlOutcome: "unknown" },
      });
      const publicInputHash = f.send.mock.calls[0][0].publicInputHash;
      f.setReceipt({
        operation,
        ack,
        publicInputHash,
        status: "accepted",
        completionObserved: true,
      });
      expect(await submit(fields)).toMatchObject({ body: { controlOutcome: "unknown" } });
      expect(await remove()).toMatchObject({ status: 409 });
      expect(f.send).toHaveBeenCalledOnce();
      f.setReceipt({
        operation,
        ack,
        publicInputHash,
        status: "unknown",
        completionObserved: true,
      });
      expect(
        await f.web.localRequest("/managed/action", {
          ...f.body,
          operation: "queue-delete",
          queuedSubmissionId: f.itemId,
          requestId: randomUUID(),
        }),
      ).toMatchObject({ status: 200 });
      expect(await remove()).toMatchObject({ status: 409, body: { error: "attachment_in_use" } });
    },
  );

  it.each(["send", "queue-add"])(
    "releases a %s pin only on a bound preflight refusal",
    async (operation) => {
      const f = fixture(true, { image: false, files: true });
      f.updateLive({ status: "running", sendEnabled: false });
      const { id, remove } = await f.upload();
      f.send.mockImplementationOnce(({ requestId, sessionId, runtimeBootId }) => ({
        accepted: false,
        completed: false,
        requestId,
        sessionId,
        runtimeBootId,
        controlOutcome: "not-dispatched",
      }));
      expect(
        await (operation === "send" ? f.post : f.add)({ allowQueue: true, attachmentIds: [id] }),
      ).toMatchObject({
        body: { controlOutcome: "not-dispatched" },
      });
      expect(await remove()).toMatchObject({ status: 200 });
    },
  );

  it("allows an old host to send directly without authorizing queue conversion", async () => {
    const f = fixture();
    const { id, remove } = await f.upload();
    expect(await f.post({ allowQueue: true, text: "", attachmentIds: [id] })).toMatchObject({
      status: 200,
    });
    expect(f.send.mock.calls[0][0]).not.toHaveProperty("allowQueue");
    expect(f.send.mock.calls[0][0]).toMatchObject({ input: [{ type: "acpAttachment", id }] });
    expect(await remove()).toMatchObject({ status: 200 });
  });

  it("releases the temporary pin when the host consumes an idle send directly", async () => {
    const f = fixture(true, { image: false, files: true });
    const { id, remove } = await f.upload();
    f.send.mockImplementationOnce(({ requestId, sessionId, runtimeBootId }) => ({
      accepted: true,
      completed: false,
      requestId,
      sessionId,
      runtimeBootId,
    }));
    expect(await f.post({ allowQueue: true, attachmentIds: [id] })).toMatchObject({ status: 200 });
    expect(f.send.mock.calls[0][0]).toMatchObject({ allowQueue: true });
    expect(await remove()).toMatchObject({ status: 200 });
  });

  it.each(["withdrawn", "finished"])(
    "reconciles a %s pin on startup without a reader",
    async (state) => {
      const f = fixture(true, { image: false, files: true });
      f.updateLive({ status: "running", sendEnabled: false });
      const { id, name, mime, size, version } = await f.upload();
      const original = await f.add({ attachmentIds: [id] });
      expect(original.status).toBe(200);
      f.setReceipt({
        operation: "queue-add",
        status: "accepted",
        ack: original.body,
        turnId: state === "withdrawn" ? null : "actual-turn",
        completionObserved: true,
      });
      if (state === "finished") f.proveCompletedUpload([{ id, name, mime, size, version }]);
      const restarted = new WebAccessService(f.web.options);
      let resolve!: () => void;
      const settled = new Promise<void>((done) => {
        resolve = done;
      });
      const store = restarted.attachmentStore;
      if (state === "withdrawn") {
        const finish = store.settleUndispatched.bind(store);
        vi.spyOn(store, "settleUndispatched").mockImplementation(async (...args) => {
          await finish(...args);
          resolve();
        });
      } else {
        const finish = store.settleQueued.bind(store);
        vi.spyOn(store, "settleQueued").mockImplementation(async (...args) => {
          const published = await finish(...args);
          resolve();
          return published;
        });
      }
      try {
        await restarted.initialize();
        await settled;
        expect(await store.pendingRequests(f.body.sessionId)).toEqual([]);
        expect(await store.list("desktop-local", f.body.sessionId)).toMatchObject([
          { id, sent: state === "finished" },
        ]);
      } finally {
        await restarted.dispose();
      }
    },
  );

  it("settles a withdrawn item only after its own receipt confirms completion", async () => {
    const f = fixture(true, { image: false, files: true });
    f.updateLive({ status: "running", sendEnabled: false });
    const { id } = await f.upload();
    const original = await f.add({ attachmentIds: [id] });
    expect(original.status).toBe(200);
    f.setReceipt({
      operation: "queue-add",
      status: "accepted",
      ack: original.body,
      turnId: null,
      completionObserved: true,
    });
    expect(
      await f.web.localRequest("/managed/action", {
        ...f.body,
        operation: "queue-delete",
        queuedSubmissionId: f.itemId,
        requestId: randomUUID(),
      }),
    ).toMatchObject({ status: 200 });
    expect(await f.web.attachmentStore.pendingRequests(f.body.sessionId)).toEqual([]);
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
