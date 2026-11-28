// @vitest-environment jsdom

import { deferred } from "@/test/deferred";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { api } from "@/core/api";
import { initializeI18n } from "@/core/i18n";
import type { RefreshReceipt } from "@/core/types";
import { REMOTE_ERROR_CODES, REMOTE_ERROR_CONTRACT } from "@agentkib/runtime-protocol";
import { RUNTIME_METHODS as M } from "../../../electron/generated/runtime-protocol";
import { ElectronRefreshCoordinator } from "../../../electron/main/refresh-coordinator";
import {
  isRuntimeQueueFull,
  RuntimeRequestError,
  type RuntimeHost,
} from "../../../electron/main/runtime-host";
import { homeKeys } from "./home-query";
import { scanSettingsActions } from "./scan-settings-actions";

beforeAll(() => initializeI18n("en-US"));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const completed = {
  kind: "discovery",
  disposition: "queued",
  request_id: "discovery-1",
  status: { kind: "discovery", state: "succeeded" },
} satisfies RefreshReceipt;

it.each(["removeRoot", "restoreExcluded"] as const)(
  "publishes %s before the discovery finishes and lets the user retry only discovery",
  async (action) => {
    const queryClient = new QueryClient();
    const row = { id: "root", path: "/tmp/excluded" };
    const key = action === "removeRoot" ? homeKeys.scanRoots() : homeKeys.excluded();
    const write = vi
      .spyOn(api, action === "removeRoot" ? "removeScanRoot" : "restoreExcludedWorkspace")
      .mockResolvedValue(undefined);
    const invalidated = deferred<void>();
    vi.spyOn(queryClient, "invalidateQueries").mockImplementationOnce(() => {
      invalidated.resolve();
      return invalidated.promise;
    });
    queryClient.setQueryData(key, [row]);
    const first = deferred<RefreshReceipt>();
    const second = deferred<RefreshReceipt>();
    const refresh = vi
      .spyOn(api, "requestDiscoveryAndWait")
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const success = vi.spyOn(toast, "success").mockReturnValue("success");
    const busy = vi.spyOn(toast, "warning").mockReturnValue("busy");
    const dismiss = vi.spyOn(toast, "dismiss").mockReturnValue("dismiss");

    const value = action === "removeRoot" ? row.id : row.path;
    await scanSettingsActions(queryClient)[action](value);

    expect(write).toHaveBeenCalledExactlyOnceWith(value);
    expect(success).toHaveBeenCalledExactlyOnceWith(
      action === "removeRoot" ? "Directory removed" : "Workspace restored",
    );
    expect(refresh).toHaveBeenCalledExactlyOnceWith();
    expect(busy).not.toHaveBeenCalled();
    await invalidated.promise;
    expect(queryClient.getQueryData(key)).toEqual([]);

    first.reject(new Error("queue-full"));
    await first.promise.catch(() => undefined);
    expect(busy).toHaveBeenCalledExactlyOnceWith(
      "Discovery busy",
      expect.objectContaining({ action: { label: "Retry", onClick: expect.any(Function) } }),
    );

    const retry = busy.mock.calls[0]?.[1]?.action;
    if (!retry || typeof retry !== "object" || !("onClick" in retry))
      throw new Error("Expected a discovery retry action");
    Reflect.apply(retry.onClick, undefined, []);
    second.resolve(completed);
    await second.promise;
    expect(dismiss).toHaveBeenCalledExactlyOnceWith("scan-settings-discovery");
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledOnce();
  },
);

it.each(["succeeded", "queue-full"] as const)(
  "keeps the saved setting while following a queued discovery to %s",
  async (outcome) => {
    const releaseLane = deferred<void>();
    const busy = new RuntimeRequestError({
      code: REMOTE_ERROR_CONTRACT.rpcApplicationFailure.ipc.rpcCode,
      message: "RPC application failure",
      data: { detail: REMOTE_ERROR_CODES.queueFull, stage: "not-dispatched" },
    });
    const request = vi.fn(async (method: string) => {
      if (method === M.refreshStorage) await releaseLane.promise;
      if (method === M.refreshDiscovery && outcome === "queue-full") throw busy;
      return method === M.listRemoteGateways ? [] : {};
    });
    const coordinator = new ElectronRefreshCoordinator({
      runtime: () => ({ request }) as unknown as RuntimeHost,
      isMainWindowVisible: () => true,
      onStatus: vi.fn(),
      onQuotaSnapshot: vi.fn(),
    });
    coordinator.start();
    coordinator.setAutomaticEnabled(false);
    try {
      const storage = coordinator.request("storage", true);
      const active = coordinator.request("discovery", false, true);
      const observed = active.catch((error: unknown) => error);
      const acknowledgment = await coordinator.requestDiscovery(true);
      expect(acknowledgment).toMatchObject({
        disposition: "already-running",
        status: { state: "queued" },
      });

      // Bridge the host result back to the renderer as the preload does.
      const refreshDiscovery = vi.fn(async (force: boolean, waitForCurrent: boolean) => {
        const joined = coordinator.requestDiscovery(force, waitForCurrent);
        expect(joined).toBe(active);
        return joined.catch((error: unknown) => {
          if (isRuntimeQueueFull(error)) throw new Error(REMOTE_ERROR_CODES.queueFull);
          throw error;
        });
      });
      vi.stubGlobal("agentkibDesktop", { home: { refreshDiscovery } });
      const write = vi.spyOn(api, "removeScanRoot").mockResolvedValue(undefined);
      const saved = vi.spyOn(toast, "success").mockReturnValue("saved");
      const reported = deferred<void>();
      const dismiss = vi.spyOn(toast, "dismiss").mockImplementation((id) => {
        reported.resolve();
        return id ?? "dismiss";
      });
      const warning = vi.spyOn(toast, "warning").mockImplementation(() => {
        reported.resolve();
        return "busy";
      });

      await scanSettingsActions(new QueryClient()).removeRoot("root");
      expect(write).toHaveBeenCalledExactlyOnceWith("root");
      expect(saved).toHaveBeenCalledExactlyOnceWith("Directory removed");
      expect(refreshDiscovery).toHaveBeenCalledExactlyOnceWith(true, true);
      expect(dismiss).not.toHaveBeenCalled();
      expect(warning).not.toHaveBeenCalled();
      expect(request.mock.calls.filter(([method]) => method === M.refreshDiscovery)).toEqual([]);

      releaseLane.resolve();
      await storage;
      const final = await observed;
      await reported.promise;
      if (outcome === "succeeded") {
        expect(final).toMatchObject({
          request_id: acknowledgment.request_id,
          status: { state: "succeeded" },
        });
        expect(dismiss).toHaveBeenCalledExactlyOnceWith("scan-settings-discovery");
        expect(warning).not.toHaveBeenCalled();
      } else {
        expect(final).toBe(busy);
        expect(coordinator.statuses()).toContainEqual(
          expect.objectContaining({ request_id: acknowledgment.request_id, state: "failed" }),
        );
        expect(warning).toHaveBeenCalledExactlyOnceWith(
          "Discovery busy",
          expect.objectContaining({ action: { label: "Retry", onClick: expect.any(Function) } }),
        );
        expect(dismiss).not.toHaveBeenCalled();
      }
      expect(request.mock.calls.filter(([method]) => method === M.refreshDiscovery)).toEqual([
        [M.refreshDiscovery, {}],
      ]);
      expect(write).toHaveBeenCalledOnce();
    } finally {
      releaseLane.resolve();
      coordinator.stop();
    }
  },
);
