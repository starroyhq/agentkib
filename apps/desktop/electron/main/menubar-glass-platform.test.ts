import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserWindow } from "electron";
import type * as Koffi from "koffi";
import {
  createMacMenubarGlassBridge,
  isMacOS26GlassVersion,
  parseMacWindowNumber,
  POPOVER_GLASS_CORNER_RADIUS,
  POPOVER_GLASS_DISABLE_ENV,
  type MenubarGlassNativeLibrary,
} from "./menubar-glass-platform";

function fakeWindow(handle: bigint, mediaSourceId: string, destroyed = false): BrowserWindow {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(handle, 0);
  return {
    isDestroyed: () => destroyed,
    getNativeWindowHandle: vi.fn(() => buffer),
    getMediaSourceId: vi.fn(() => mediaSourceId),
  } as unknown as BrowserWindow;
}

describe("macOS 26 menubar native glass platform bridge", () => {
  let userDataDir: string;

  beforeEach(() => {
    userDataDir = mkdtempSync(path.join(os.tmpdir(), "agentkib-menubar-glass-test-"));
  });

  afterEach(() => {
    rmSync(userDataDir, { recursive: true, force: true });
  });

  it("gates native glass by macOS product version (>= 26) and parses windowNumber from media source id", () => {
    expect(isMacOS26GlassVersion("26.0")).toBe(true);
    expect(isMacOS26GlassVersion("26.1.3")).toBe(true);
    expect(isMacOS26GlassVersion("27.2.1")).toBe(true);
    expect(isMacOS26GlassVersion("15.5")).toBe(false);
    expect(isMacOS26GlassVersion("14.7.1")).toBe(false);
    expect(isMacOS26GlassVersion("13.3")).toBe(false);
    expect(isMacOS26GlassVersion("")).toBe(false);

    expect(parseMacWindowNumber("window:12110:0")).toBe(12110);
    expect(parseMacWindowNumber("window:1:0")).toBe(1);
    expect(parseMacWindowNumber("window:0:0")).toBeUndefined();
    expect(parseMacWindowNumber("screen:12110:0")).toBeUndefined();
    expect(parseMacWindowNumber("")).toBeUndefined();
  });

  it("never loads the native dylib on macOS 15 or earlier (Darwin 24)", () => {
    const loadLibrary = vi.fn();
    const bridge = createMacMenubarGlassBridge({
      platform: "darwin",
      systemVersion: () => "15.5",
      env: {},
      appVersion: () => "0.37.9",
      userDataDir: () => userDataDir,
      loadLibrary,
    });

    expect(bridge.isEligible()).toBe(false);
    expect(bridge.attach(fakeWindow(0x1234n, "window:42:0"))).toBe(false);
    expect(bridge.detach(fakeWindow(0x1234n, "window:42:0"))).toBe(false);
    expect(loadLibrary).not.toHaveBeenCalled();
  });

  it("honors the environment opt-out switch without loading the native dylib", () => {
    const loadLibrary = vi.fn();
    const bridge = createMacMenubarGlassBridge({
      platform: "darwin",
      systemVersion: () => "26.1",
      env: { [POPOVER_GLASS_DISABLE_ENV]: "1" },
      appVersion: () => "0.37.9",
      userDataDir: () => userDataDir,
      loadLibrary,
    });

    expect(bridge.isEligible()).toBe(false);
    expect(bridge.attach(fakeWindow(0x1234n, "window:42:0"))).toBe(false);
    expect(loadLibrary).not.toHaveBeenCalled();
  });

  it("writes a userData crash-guard marker around library load and native calls, reading handles freshly each call", () => {
    const markerFile = path.join(userDataDir, "menubar-glass-probe.json");
    let markerDuringLoad: string | undefined;
    let markerDuringAttach: string | undefined;
    const nativeLib: MenubarGlassNativeLibrary = {
      attach: vi.fn(() => {
        markerDuringAttach = readFileSync(markerFile, "utf8");
        return 1;
      }),
      detach: vi.fn(() => 1),
    };
    const loadLibrary = vi.fn(() => {
      markerDuringLoad = readFileSync(markerFile, "utf8");
      return nativeLib;
    });
    const bridge = createMacMenubarGlassBridge({
      platform: "darwin",
      systemVersion: () => "26.0",
      env: {},
      appVersion: () => "0.37.9",
      userDataDir: () => userDataDir,
      loadLibrary,
    });

    let currentHandle = 0x1000n;
    let currentMediaId = "window:101:0";
    const win = {
      isDestroyed: () => false,
      getNativeWindowHandle: vi.fn(() => {
        const buf = Buffer.alloc(8);
        buf.writeBigUInt64LE(currentHandle, 0);
        return buf;
      }),
      getMediaSourceId: vi.fn(() => currentMediaId),
    } as unknown as BrowserWindow;

    expect(bridge.isEligible()).toBe(true);
    expect(bridge.attach(win)).toBe(true);
    expect(JSON.parse(markerDuringLoad ?? "{}")).toEqual({ version: "0.37.9" });
    expect(JSON.parse(markerDuringAttach ?? "{}")).toEqual({ version: "0.37.9" });
    expect(existsSync(markerFile)).toBe(false);
    expect(nativeLib.attach).toHaveBeenCalledWith(0x1000n, 101, POPOVER_GLASS_CORNER_RADIUS, 0);

    // Mutating the window's handle/id proves detach reads them fresh and never caches pointers.
    currentHandle = 0x2000n;
    currentMediaId = "window:202:0";
    expect(bridge.detach(win)).toBe(true);
    expect(nativeLib.detach).toHaveBeenCalledWith(0x2000n, 202);
    expect(win.getNativeWindowHandle).toHaveBeenCalledTimes(2);
    expect(win.getMediaSourceId).toHaveBeenCalledTimes(2);
    expect(existsSync(markerFile)).toBe(false);
  });

  it("disables native glass for the same app version when a prior crash marker remains, and resets on upgrade", () => {
    const markerFile = path.join(userDataDir, "menubar-glass-probe.json");
    writeFileSync(markerFile, JSON.stringify({ version: "0.37.9" }), "utf8");

    const sameVersionLoader = vi.fn();
    const sameVersionBridge = createMacMenubarGlassBridge({
      platform: "darwin",
      systemVersion: () => "26.1",
      env: {},
      appVersion: () => "0.37.9",
      userDataDir: () => userDataDir,
      loadLibrary: sameVersionLoader,
    });
    expect(sameVersionBridge.isEligible()).toBe(false);
    expect(sameVersionBridge.attach(fakeWindow(0x1234n, "window:42:0"))).toBe(false);
    expect(sameVersionLoader).not.toHaveBeenCalled();
    expect(existsSync(markerFile)).toBe(true);

    // A newer app version clears the stale marker and re-enables native glass.
    const nextVersionLib: MenubarGlassNativeLibrary = {
      attach: vi.fn(() => 1),
      detach: vi.fn(() => 1),
    };
    const nextVersionLoader = vi.fn(() => nextVersionLib);
    const nextVersionBridge = createMacMenubarGlassBridge({
      platform: "darwin",
      systemVersion: () => "26.1",
      env: {},
      appVersion: () => "0.38.0",
      userDataDir: () => userDataDir,
      loadLibrary: nextVersionLoader,
    });
    expect(nextVersionBridge.isEligible()).toBe(true);
    expect(nextVersionBridge.attach(fakeWindow(0x1234n, "window:42:0"))).toBe(true);
    expect(nextVersionLoader).toHaveBeenCalledOnce();
    expect(existsSync(markerFile)).toBe(false);
  });

  it.each(["{", "", "{}"])(
    "rewrites a corrupt crash marker (%j) to the current version so glass stays off this version and recovers on upgrade",
    (corrupt) => {
      const markerFile = path.join(userDataDir, "menubar-glass-probe.json");
      writeFileSync(markerFile, corrupt, "utf8");

      const firstLoader = vi.fn();
      const firstBridge = createMacMenubarGlassBridge({
        platform: "darwin",
        systemVersion: () => "26.1",
        env: {},
        appVersion: () => "0.37.9",
        userDataDir: () => userDataDir,
        loadLibrary: firstLoader,
      });
      expect(firstBridge.isEligible()).toBe(false);
      expect(firstLoader).not.toHaveBeenCalled();
      expect(JSON.parse(readFileSync(markerFile, "utf8"))).toEqual({ version: "0.37.9" });

      // Second launch on the same version still stays safe.
      const secondBridge = createMacMenubarGlassBridge({
        platform: "darwin",
        systemVersion: () => "26.1",
        env: {},
        appVersion: () => "0.37.9",
        userDataDir: () => userDataDir,
        loadLibrary: firstLoader,
      });
      expect(secondBridge.isEligible()).toBe(false);
      expect(firstLoader).not.toHaveBeenCalled();

      // Upgrading to a new version clears the marker and re-enables native glass.
      const upgradedLib: MenubarGlassNativeLibrary = {
        attach: vi.fn(() => 1),
        detach: vi.fn(() => 1),
      };
      const upgradedLoader = vi.fn(() => upgradedLib);
      const upgradedBridge = createMacMenubarGlassBridge({
        platform: "darwin",
        systemVersion: () => "26.1",
        env: {},
        appVersion: () => "0.38.0",
        userDataDir: () => userDataDir,
        loadLibrary: upgradedLoader,
      });
      expect(upgradedBridge.isEligible()).toBe(true);
      expect(existsSync(markerFile)).toBe(false);
      expect(upgradedBridge.attach(fakeWindow(0x1234n, "window:42:0"))).toBe(true);
      expect(upgradedLoader).toHaveBeenCalledOnce();
      expect(existsSync(markerFile)).toBe(false);
    },
  );

  it("refuses to load the dylib when writing the crash-guard marker fails", () => {
    const blockedPath = path.join(userDataDir, "not-a-dir");
    writeFileSync(blockedPath, "occupied", "utf8");
    const loadLibrary = vi.fn();
    const bridge = createMacMenubarGlassBridge({
      platform: "darwin",
      systemVersion: () => "26.1",
      env: {},
      appVersion: () => "0.37.9",
      userDataDir: () => blockedPath,
      loadLibrary,
    });

    expect(bridge.isEligible()).toBe(true);
    expect(bridge.attach(fakeWindow(0x1234n, "window:42:0"))).toBe(false);
    expect(loadLibrary).not.toHaveBeenCalled();
  });

  it("rejects destroyed windows and malformed handles before invoking native code", () => {
    const nativeLib: MenubarGlassNativeLibrary = {
      attach: vi.fn(() => 1),
      detach: vi.fn(() => 1),
    };
    const bridge = createMacMenubarGlassBridge({
      platform: "darwin",
      systemVersion: () => "26.1",
      env: {},
      appVersion: () => "0.37.9",
      userDataDir: () => userDataDir,
      loadLibrary: () => nativeLib,
    });

    expect(bridge.attach(fakeWindow(0x1234n, "window:42:0", true))).toBe(false);
    expect(bridge.attach(fakeWindow(0n, "window:42:0"))).toBe(false);
    expect(bridge.attach(fakeWindow(0x1234n, "window:0:0"))).toBe(false);
    expect(bridge.attach(fakeWindow(0x1234n, "screen:42:0"))).toBe(false);
    expect(nativeLib.attach).not.toHaveBeenCalled();
  });

  describe("compiled macOS dylib", () => {
    let dylibDir: string | undefined;
    let dylibPath: string | undefined;

    beforeAll(() => {
      if (process.platform !== "darwin") return;
      dylibDir = mkdtempSync(path.join(os.tmpdir(), "agentkib-menubar-glass-dylib-"));
      dylibPath = path.join(dylibDir, "menubar-glass.dylib");
      const stageScript = path.resolve(
        import.meta.dirname,
        "../../scripts/stage-menubar-glass.mjs",
      );
      execFileSync(process.execPath, [stageScript, dylibPath], {
        stdio: "pipe",
        timeout: 60_000,
      });
    }, 60_000);

    afterAll(() => {
      if (dylibDir) rmSync(dylibDir, { recursive: true, force: true });
    });

    it.runIf(process.platform === "darwin")(
      "returns 0 from the compiled macOS dylib when NSApp is unavailable in the test process",
      () => {
        expect(dylibPath).toBeTruthy();
        const requireHere = createRequire(import.meta.url);
        const koffi = requireHere("koffi") as typeof Koffi;
        const lib = koffi.load(dylibPath!);
        const attach = lib.func("agentkib_menubar_glass_attach", "int", [
          "uintptr_t",
          "int64_t",
          "double",
          "int",
        ]) as (
          viewHandle: bigint,
          windowNumber: number,
          cornerRadius: number,
          style: number,
        ) => number;
        const detach = lib.func("agentkib_menubar_glass_detach", "int", [
          "uintptr_t",
          "int64_t",
        ]) as (viewHandle: bigint, windowNumber: number) => number;

        expect(attach(0n, 1, 24, 0)).toBe(0);
        expect(detach(0n, 1)).toBe(0);
        expect(attach(0xdeadbeefn, 0, 24, 0)).toBe(0);
        expect(detach(0xdeadbeefn, 0)).toBe(0);
        expect(attach(0xdeadbeefn, -1, 24, 0)).toBe(0);
        expect(detach(0xdeadbeefn, -1)).toBe(0);
        expect(attach(0xdeadbeefn, 999_999, 24, 0)).toBe(0);
        expect(detach(0xdeadbeefn, 999_999)).toBe(0);
      },
    );
  });
});
