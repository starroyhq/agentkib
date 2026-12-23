// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import {
  READ_DELIVERY_CANCEL,
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
  type ReadDeliveryDeleteProof,
  type ReadDeliveryReply,
  type ReadDeliveryTarget,
} from "@agentkib/backend/read-delivery-ipc";
import { openReadDeliveryService } from "@agentkib/backend/read-delivery-service";
import { registeredReadDeliverySource } from "../electron/main/web/read-delivery-fixture";
import { openQueueReadWorld } from "../../../packages/backend/src/sessions/queue-read-world";
import {
  captureReadDeliveryDeleteProtection,
  captureReadDeliveryDirectories,
  captureReadDeliveryScope,
  captureReadDeliveryStorage,
  closeOrTransferQueueRead,
  needsReadDeliveryDeleteProtection,
  setReadDeliverySourceKind,
} from "../../../packages/backend/src/sessions/read-delivery-observation";

const unavailable = { error: { data: { detail: REMOTE_ERROR_CODES.sessionUnavailable } } };

async function withTicket(exercise: (tools: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "delete-evidence-"));
  try {
    const tools = await setup(root);
    try {
      await exercise(tools);
    } finally {
      tools.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function setup(root: string) {
  const sessionId = "fixture-session";
  const workspaceId = "fixture-workspace";
  const source = await registeredReadDeliverySource(root, root, { sessionId, workspaceId });
  const service = openReadDeliveryService(root);
  const world = openQueueReadWorld(root);
  const client = {};
  async function read(version: "same-ticket-v1" | undefined, available = true) {
    return service.request(
      client,
      READ_DELIVERY_READ,
      {
        deliveryRequestId: randomUUID(),
        ...(version && { deleteProtection: version }),
        host: { request: { operation: "capabilities", sessionId } },
      },
      () => true,
      async () => {
        closeOrTransferQueueRead(world.read(sessionId));
        captureReadDeliveryScope(sessionId, workspaceId);
        captureReadDeliveryDirectories(...source.directories);
        captureReadDeliveryStorage(source.storage);
        setReadDeliverySourceKind(source.kind);
        if (available && needsReadDeliveryDeleteProtection())
          captureReadDeliveryDeleteProtection({
            decision: "protected",
            current: () => true,
            close: () => {},
          });
        return { result: { sessionId, features: { delete: { available } } } };
      },
    );
  }
  async function issue() {
    const { result } = await read("same-ticket-v1");
    const { candidate, target } = result as ReadDeliveryReply<unknown>;
    const proof = candidate?.deleteProof;
    if (!candidate || !proof) throw new Error("Fixture capability proof is missing");
    expect(proof).toEqual({ candidateId: candidate.id, decision: "protected" });
    return { candidate: candidate.id, target, binding: "a".repeat(43), deleteProof: proof };
  }
  type Preparation = {
    target: ReadDeliveryTarget;
    candidate: string;
    binding: string;
    deleteProof?: ReadDeliveryDeleteProof;
  };
  return {
    read,
    issue,
    prepare: (input: Preparation, connection: object = client) =>
      service.request(
        connection,
        READ_DELIVERY_PREPARE,
        input,
        () => true,
        async () => ({}),
      ),
    cancel: (candidate: string) =>
      service.request(
        client,
        READ_DELIVERY_CANCEL,
        { candidate },
        () => true,
        async () => ({}),
      ),
    close() {
      service.close();
      world.close();
    },
  };
}

it("prepares the original delete verdict only once on its original private connection", () =>
  withTicket(async ({ issue, prepare }) => {
    const input = await issue();
    expect(await prepare(input, {})).toMatchObject(unavailable);
    expect(await prepare(input)).toMatchObject({
      result: { instance: expect.any(String), slot: expect.any(Number) },
    });
    expect(await prepare(input)).toMatchObject(unavailable);
  }));

it("withholds a protected ticket if the delete verdict is replaced or omitted", () =>
  withTicket(async ({ issue, prepare, cancel }) => {
    const original = await issue();
    expect(
      await prepare({
        ...original,
        deleteProof: { ...original.deleteProof, decision: "independent" },
      }),
    ).toMatchObject(unavailable);
    expect(await prepare(original)).toMatchObject(unavailable);

    const omitted = await issue();
    // Drop the witness on the wire while retaining the rest of the request.
    const { deleteProof: _removed, ...without } = omitted;
    expect(await prepare(without)).toMatchObject(unavailable);

    const cancelled = await issue();
    expect(await cancel(cancelled.candidate)).toEqual({ result: null });
    expect(await prepare(cancelled)).toMatchObject(unavailable);
  }));

it("recognizes the private version even when the provider already denies deletion", () =>
  withTicket(async ({ read }) => {
    expect(await read(undefined, false)).toMatchObject(unavailable);
    const result = await read("same-ticket-v1", false);
    expect(result).toMatchObject({
      result: {
        candidate: { target: { deleteProtection: "same-ticket-v1" } },
        result: { features: { delete: { available: false } } },
      },
    });
    expect(result.result).not.toHaveProperty("candidate.deleteProof");
  }));
