// @vitest-environment node
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { describe, expect, it, vi } from "vitest";
import type { WebAccessService } from "../web/service";
import type { IpcRegistrar } from "./registrar";

const mocks = vi.hoisted(() => ({
  getPath: vi.fn(),
  willQuit: vi.fn(),
  openPath: vi.fn(),
  locked: new Set<string>(),
}));
vi.mock("electron", () => ({
  app: { getPath: mocks.getPath, on: mocks.willQuit },
  shell: { openPath: mocks.openPath },
}));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      if (mocks.locked.has(String(args[0])))
        throw Object.assign(new Error("Locked copy"), { code: "EBUSY" });
      return actual.rmSync(...args);
    },
  };
});
vi.mock("../web/server-lifecycle", () => ({
  fileRoots: async () => [{ id: "workspace" }],
}));
import { localRevealTarget, registerArtifactActions } from "./artifact-actions";

describe("local file manager target", () => {
  it("uses the session directory and rejects explicit UNC, device paths and streams before filesystem access", () => {
    expect(localRevealTarget("docs/notes.txt:3", "C:\\work", true)).toBe(
      "C:\\work\\docs\\notes.txt",
    );
    expect(localRevealTarget("file:///C:/work/notes.txt", undefined, true)).toBe(
      "C:\\work\\notes.txt",
    );
    for (const path of [
      "\\\\fixture\\share\\notes.txt",
      "file://fixture/share/notes.txt",
      "\\\\?\\C:\\work\\notes.txt",
      "C:\\work\\notes.txt:stream",
    ]) {
      expect(() => localRevealTarget(path, "C:\\work", true)).toThrow("artifact_not_found");
    }
  });
});

it("opens new copies and cleans unlocked directories when a reader keeps a copy locked", async () => {
  const profile = await mkdtemp(join(tmpdir(), "ak-artifact-open-"));
  vi.useFakeTimers({ toFake: ["performance"] });
  try {
    const root = join(profile, "artifact-open");
    const retained = join(root, "open-000001");
    const removable = join(root, "open-000002");
    await mkdir(retained, { recursive: true });
    await mkdir(removable);
    mocks.locked.add(retained);
    mocks.getPath.mockReturnValue(profile);
    mocks.openPath.mockResolvedValue("");
    const mainFrame = {};
    const window = { webContents: { mainFrame } } as BrowserWindow;
    const host = {
      localDevice: { id: "local" },
      catalogSession: async () => ({ workspace_id: "workspace" }),
      workspaceFileLease: async () => undefined,
      desktopArtifacts: {
        async copyForDesktopOpen(
          _scope: unknown,
          _id: string,
          _revision: string,
          directory: string,
        ) {
          const copy = join(directory, "preview.pdf");
          await writeFile(copy, "%PDF-1.7\n");
          return copy;
        },
      },
    } as unknown as WebAccessService;
    const handle = vi.fn<IpcRegistrar["handle"]>();
    registerArtifactActions(handle, () => window, host);
    const open = () =>
      handle.mock.calls[0]![1]({ senderFrame: mainFrame } as IpcMainInvokeEvent, {
        action: "open",
        sessionId: "session",
        artifactId: "file",
        revision: "revision",
      });
    await expect(open()).resolves.toBeUndefined();
    expect(existsSync(removable)).toBe(false);
    expect(existsSync(retained)).toBe(true);

    vi.advanceTimersByTime(1001);
    await expect(open()).resolves.toBeUndefined();
    const [lockedCopy, unlockedCopy] = mocks.openPath.mock.calls.map(([copy]) => dirname(copy));
    expect(lockedCopy).toBeDefined();
    expect(unlockedCopy).toBeDefined();
    mocks.locked.add(lockedCopy!);
    const quit = mocks.willQuit.mock.lastCall?.[1];
    expect(quit).not.toThrow();
    expect(existsSync(lockedCopy!)).toBe(true);
    expect(existsSync(unlockedCopy!)).toBe(false);
  } finally {
    mocks.locked.clear();
    vi.useRealTimers();
    await rm(profile, { recursive: true, force: true });
  }
});
