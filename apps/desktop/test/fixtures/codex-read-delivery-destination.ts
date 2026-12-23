import { expect, vi } from "vitest";
import {
  READ_DELIVERY_CANCEL,
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
} from "@agentkib/backend/read-delivery-ipc";
import { openReadDeliveryService } from "@agentkib/backend/read-delivery-service";
import { RuntimeRequestError } from "../../electron/main/runtime-host";
import type { HostSessionRequest } from "../../electron/main/web/service";
import { ReadDeliveryStorage } from "../../../../packages/backend/src/sessions/read-delivery-storage";
import { startHost } from "../session-baseline/harness";
import type { fixture } from "./codex-auto-continue";

type Fixture = ReturnType<typeof fixture>;
export type Stage = "read" | "prepare" | "handoff";
export type DeliveryTransport = "paired HTTP" | "paired WebSocket" | "desktop direct";

export async function withDestination(
  f: Fixture,
  transport: DeliveryTransport,
  change: (stage: Stage) => Promise<void> | void,
  exercise: (read: (path: string) => Promise<{ status: number; body: unknown }>) => Promise<void>,
) {
  const authority = openReadDeliveryService(f.root);
  const client = {};
  let prepared = false;
  const writeTable = ReadDeliveryStorage.prototype.writeTable;
  const observeHandoff = vi.spyOn(ReadDeliveryStorage.prototype, "writeTable");
  observeHandoff.mockImplementation(function (this: ReadDeliveryStorage, table) {
    const result = writeTable.call(this, table);
    if (prepared && table.slots.every((slot) => slot === null)) {
      prepared = false;
      const completion = change("handoff");
      expect(completion).toBeUndefined();
    }
    return result;
  });
  try {
    const host = await startHost({
      root: f.root,
      workspace: f.workspace,
      rpc: async (_method, input) => {
        const { request } = (input as HostSessionRequest).host;
        if (request.operation === "catalog") return { sessions: [f.summary] };
        throw new Error("Protected reads must use their private observation");
      },
      readDelivery: {
        dataDir: f.root,
        connect: () => ({
          current: () => true,
          async request<T>(method: string, input: unknown): Promise<T> {
            if (
              method !== READ_DELIVERY_READ &&
              method !== READ_DELIVERY_PREPARE &&
              method !== READ_DELIVERY_CANCEL
            )
              throw new Error("Unexpected private operation");
            const reply = await authority.request(
              client,
              method,
              input,
              () => true,
              async () => {
                const { request } = (input as HostSessionRequest).host;
                return {
                  result:
                    request.operation === "capabilities"
                      ? await f.web.managedQuery(request)
                      : await f.web.managedQueueList(request),
                };
              },
            );
            if (reply.error)
              throw new RuntimeRequestError(
                reply.error as ConstructorParameters<typeof RuntimeRequestError>[0],
              );
            if (method === READ_DELIVERY_READ) await change("read");
            if (method === READ_DELIVERY_PREPARE) {
              await change("prepare");
              prepared = true;
            }
            return reply.result as T;
          },
        }),
      },
    });
    const socket = transport === "paired WebSocket" ? await host.socket() : undefined;
    try {
      await exercise(
        socket?.request ?? (transport === "desktop direct" ? host.desktop : host.http),
      );
    } finally {
      socket?.close();
      await host.dispose();
    }
  } finally {
    observeHandoff.mockRestore();
    authority.close();
  }
}
