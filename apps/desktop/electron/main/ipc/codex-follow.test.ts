import { expect, it, vi } from "vitest";
import { ipcMain, type IpcMainInvokeEvent } from "electron";
import { RUNTIME_METHODS } from "../../generated/runtime-protocol";
import type { RuntimeHost } from "../runtime-host";
import { registerRuntimeIpc } from "./runtime";

vi.mock("electron", () => ({
  app: { isPackaged: false, getAppPath: () => "/fixture/desktop" },
  ipcMain: { handle: vi.fn() },
  shell: { showItemInFolder: vi.fn() },
}));

it("checks the renderer before submitting explicit follow to the local runtime", () => {
  const event = {} as IpcMainInvokeEvent;
  const request = vi.fn();
  registerRuntimeIpc({
    dataDir: "/trusted/desktop/data",
    runtime: () => ({ request }) as unknown as RuntimeHost,
    assertTrustedRenderer(sender) {
      if (sender !== event) throw new Error("Untrusted renderer");
    },
    withRuntimeCapabilities: (value) => value,
  });

  const handler = vi
    .mocked(ipcMain.handle)
    .mock.calls.find(([channel]) => channel === "agentkib:codex:follow-desktop")?.[1];
  expect(handler).toBeDefined();
  const input = { sessionId: "fixture", runtimeBootId: "boot", expectedRevision: 2 };
  expect(() => handler!({} as IpcMainInvokeEvent, input)).toThrow("Untrusted renderer");
  expect(() => handler!(event, { ...input, expectedRevision: -1 })).toThrow(
    "Invalid expected revision",
  );
  expect(request).not.toHaveBeenCalled();

  handler!(event, { ...input, deviceId: "smuggled" });
  expect(request).toHaveBeenCalledExactlyOnceWith(RUNTIME_METHODS.sessionRequest, {
    host: { request: { operation: "codex-follow-desktop", ...input } },
  });
});
