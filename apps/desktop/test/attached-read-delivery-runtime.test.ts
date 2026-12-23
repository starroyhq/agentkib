// @vitest-environment node
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import path from "node:path";
import {
  consumeReadDelivery,
  type ReadDeliveryTicket,
} from "@agentkib/backend/read-delivery-coordination";
import {
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
  type ReadDeliveryReply,
} from "@agentkib/backend/read-delivery-ipc";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { expect, it, vi } from "vitest";
import { DesktopRuntimeHost } from "../electron/main/runtime-host";
import { RuntimeRouter } from "../electron/main/runtime-router";
import { createStdioTransport } from "../electron/main/runtime-transport";
import { fixture } from "./fixtures/codex-auto-continue";

const { createIsolatedWorkerEnvironment } = createRequire(import.meta.url)(
  "../scripts/backend-worker-smoke-environment.cjs",
) as { createIsolatedWorkerEnvironment(root: string): NodeJS.ProcessEnv };

it("receives and spends a prepared Codex queue read through the attached runtime", async () => {
  const sample = fixture(true);
  await sample.web.closeAsync();
  await mkdir(path.join(sample.root, "tmp"));
  const portProbe = createServer().listen(0, "127.0.0.1");
  await once(portProbe, "listening");
  const address = portProbe.address();
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));
  if (!address || typeof address === "string") throw new Error("Expected an ephemeral TCP port");
  await writeFile(
    path.join(sample.root, "preferences.json"),
    JSON.stringify({
      session_index_enabled: false,
      session_content_search_enabled: false,
      mcp_network: { port: address.port, lan_enabled: false, lan_risk_accepted: false },
    }),
  );
  const environment = {
    ...createIsolatedWorkerEnvironment(sample.root),
    CODEX_HOME: sample.home,
    PATH: sample.bin,
  };
  const host = new DesktopRuntimeHost({
    executablePath: process.execPath,
    args: [path.resolve("dist-electron/backend.cjs")],
    clientVersion: "test",
    maxRestarts: 0,
    createTransport: (options) => createStdioTransport({ ...options, environment }),
  });
  const router = new RuntimeRouter(host, sample.root);
  try {
    await router.start();
    const sessionId = sample.summary.id;
    for (const operation of ["queue-list", "capabilities"] as const) {
      const requestId = `attached-${operation}`;
      const queue = operation === "queue-list";
      const response = await router.request<ReadDeliveryReply<unknown>>(READ_DELIVERY_READ, {
        deliveryRequestId: requestId,
        ...(!queue && { deleteProtection: "not-required-v1" }),
        host: {
          target: "codex",
          request: { operation, sessionId, ...(queue && { ownerWaitOnly: true }) },
        },
      });
      if (queue) expect(response.result).toEqual({ data: [], complete: true, nextCursor: null });
      else expect(response.result).toMatchObject({ sessionId, features: expect.any(Object) });
      expect(response.target).toEqual({
        requestId,
        sessionId,
        operation,
        role: queue ? "owner-wait" : "capabilities",
        ...(!queue && { deleteProtection: "not-required-v1" }),
      });
      expect(response.candidate).toBeDefined();
      const candidate = response.candidate!;
      const binding = "a".repeat(43);
      const preparation = { candidate: candidate.id, binding, target: response.target };
      await expect(
        router.request(READ_DELIVERY_PREPARE, {
          ...preparation,
          target: { ...preparation.target, requestId: "another-fixture-read" },
        }),
      ).rejects.toMatchObject({ data: { detail: REMOTE_ERROR_CODES.sessionUnavailable } });
      const ticket = await router.request<ReadDeliveryTicket>(READ_DELIVERY_PREPARE, preparation);
      const handoff = vi.fn(() => response.result);
      expect(consumeReadDelivery(sample.root, candidate.instance, ticket, binding, handoff)).toBe(
        response.result,
      );
      expect(() =>
        consumeReadDelivery(sample.root, candidate.instance, ticket, binding, handoff),
      ).toThrow();
      expect(handoff).toHaveBeenCalledOnce();
    }
  } finally {
    await router.stop();
  }
});
