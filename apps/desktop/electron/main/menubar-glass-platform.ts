import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { app, type BrowserWindow } from "electron";
import type * as Koffi from "koffi";
import { POPOVER_GLASS_CORNER_RADIUS } from "../api";

export { POPOVER_GLASS_CORNER_RADIUS };

/** Setting this environment variable to "1" or "true" disables native Liquid Glass. */
export const POPOVER_GLASS_DISABLE_ENV = "AGENTKIB_DISABLE_MENUBAR_GLASS";

const CRASH_GUARD_FILENAME = "menubar-glass-probe.json";
const GLASS_STYLE_REGULAR = 0;

/** Returns true on macOS 26.0+ using the OS product version (process.getSystemVersion()). */
export function isMacOS26GlassVersion(systemVersion: string): boolean {
  const match = /^(\d+)(?:\.(\d+))?/.exec(systemVersion.trim());
  if (!match) return false;
  const major = Number.parseInt(match[1], 10);
  return Number.isFinite(major) && major >= 26;
}

/** Extracts the positive macOS CGWindowID / NSWindow.windowNumber from BrowserWindow.getMediaSourceId(). */
export function parseMacWindowNumber(mediaSourceId: string): number | undefined {
  const match = /^window:(\d+):/.exec(mediaSourceId);
  if (!match) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** Reads the macOS OS product version when available (Electron main process). */
export function currentSystemVersion(): string {
  const getter = (process as NodeJS.Process & { getSystemVersion?: () => string }).getSystemVersion;
  if (typeof getter !== "function") return "";
  try {
    return getter.call(process) ?? "";
  } catch {
    return "";
  }
}

export interface MenubarGlassNativeLibrary {
  attach(viewHandle: bigint, windowNumber: number, cornerRadius: number, style: number): number;
  detach(viewHandle: bigint, windowNumber: number): number;
}

export interface MacMenubarGlassBridge {
  /** Whether native macOS 26 Liquid Glass is eligible to attempt (before loading the dylib). */
  isEligible(): boolean;
  /** Synchronously attaches NSGlassEffectView to the popover window's root contentView. */
  attach(window: BrowserWindow, cornerRadius?: number): boolean;
  /** Synchronously detaches NSGlassEffectView from the popover window's root contentView. */
  detach(window: BrowserWindow): boolean;
}

interface MenubarGlassBridgeOptions {
  platform?: NodeJS.Platform;
  systemVersion?: () => string;
  env?: NodeJS.ProcessEnv;
  appVersion?: () => string;
  userDataDir?: () => string | undefined;
  loadLibrary?: () => MenubarGlassNativeLibrary | undefined;
}

function defaultUserDataDir(): string | undefined {
  try {
    return typeof app.getPath === "function" ? app.getPath("userData") : undefined;
  } catch {
    return undefined;
  }
}

function defaultAppVersion(): string {
  try {
    return typeof app.getVersion === "function" ? app.getVersion() : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function loadPackagedOrLocalLibrary(): MenubarGlassNativeLibrary | undefined {
  const unpackedRoot = app.isPackaged
    ? path.join(
        app.getAppPath().replace(/app\.asar$/, "app.asar.unpacked"),
        "dist-electron",
        "native",
      )
    : path.resolve(__dirname, "native");
  const dylibPath = path.join(unpackedRoot, "menubar-glass.dylib");
  if (!existsSync(dylibPath)) return undefined;
  const anchor = app.isPackaged
    ? path.join(path.dirname(unpackedRoot), "main.cjs")
    : path.join(__dirname, "main.cjs");
  const requireFromMain = createRequire(anchor);
  try {
    const koffiPath = path.join(unpackedRoot, "koffi");
    const koffi = (
      existsSync(koffiPath) ? requireFromMain(koffiPath) : requireFromMain("koffi")
    ) as typeof Koffi;
    const library = koffi.load(dylibPath);
    const attach = library.func("agentkib_menubar_glass_attach", "int", [
      "uintptr_t",
      "int64_t",
      "double",
      "int",
    ]) as Koffi.KoffiFunc<
      (viewHandle: bigint, windowNumber: number, cornerRadius: number, style: number) => number
    >;
    const detach = library.func("agentkib_menubar_glass_detach", "int", [
      "uintptr_t",
      "int64_t",
    ]) as Koffi.KoffiFunc<(viewHandle: bigint, windowNumber: number) => number>;
    // Calls are strictly synchronous so AppKit mutations always run on the macOS main thread.
    return {
      attach: (viewHandle, windowNumber, cornerRadius, style) =>
        attach(viewHandle, windowNumber, cornerRadius, style),
      detach: (viewHandle, windowNumber) => detach(viewHandle, windowNumber),
    };
  } catch {
    return undefined;
  }
}

function readWindowIdentity(
  window: BrowserWindow,
): { viewHandle: bigint; windowNumber: number } | undefined {
  if (window.isDestroyed()) return undefined;
  if (typeof window.getNativeWindowHandle !== "function") return undefined;
  if (typeof window.getMediaSourceId !== "function") return undefined;
  const buffer = window.getNativeWindowHandle();
  if (!Buffer.isBuffer(buffer) || buffer.byteLength < 8) return undefined;
  const viewHandle = buffer.readBigUInt64LE(0);
  if (viewHandle === 0n) return undefined;
  const windowNumber = parseMacWindowNumber(window.getMediaSourceId());
  if (!windowNumber) return undefined;
  return { viewHandle, windowNumber };
}

function isDisabledByEnv(env: NodeJS.ProcessEnv): boolean {
  const value = env[POPOVER_GLASS_DISABLE_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true";
}

/**
 * Loads and guards the minimal macOS 26 Liquid Glass dylib:
 * - Never loads the dylib below macOS 26 (checked via process.getSystemVersion()) or when opted out.
 * - Writes a JS crash-guard marker in userData before each native call and clears it on return;
 *   if a previous run of the same app version left the marker behind, glass stays disabled for that version.
 * - Reads window handle and windowNumber freshly per call, never caching raw pointers.
 */
export function createMacMenubarGlassBridge(
  options: MenubarGlassBridgeOptions = {},
): MacMenubarGlassBridge {
  const getPlatform = () => options.platform ?? process.platform;
  const getSystemVersion = options.systemVersion ?? currentSystemVersion;
  const env = options.env ?? process.env;
  const getAppVersion = options.appVersion ?? defaultAppVersion;
  const getUserDataDir = options.userDataDir ?? defaultUserDataDir;
  const loadLibrary = options.loadLibrary ?? loadPackagedOrLocalLibrary;

  let initializedCrashGuard = false;
  let disabledByCrashGuard = false;
  let loaded = false;
  let library: MenubarGlassNativeLibrary | undefined;

  const markerPath = (): string | undefined => {
    const dir = getUserDataDir();
    return dir ? path.join(dir, CRASH_GUARD_FILENAME) : undefined;
  };

  const writeCrashMarker = (file: string): boolean => {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ version: getAppVersion() }), "utf8");
      return true;
    } catch {
      try {
        rmSync(file, { force: true });
      } catch {
        // Best-effort cleanup of a partial marker file.
      }
      return false;
    }
  };

  const inspectCrashGuard = (): boolean => {
    if (initializedCrashGuard) return disabledByCrashGuard;
    initializedCrashGuard = true;
    const file = markerPath();
    if (!file || !existsSync(file)) return false;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      const version =
        parsed &&
        typeof parsed === "object" &&
        typeof (parsed as { version?: unknown }).version === "string"
          ? (parsed as { version: string }).version
          : undefined;
      if (!version) {
        // Unreadable or malformed marker shape: disable for this version and rewrite so upgrade recovers.
        disabledByCrashGuard = true;
        writeCrashMarker(file);
        return true;
      }
      if (version === getAppVersion()) {
        disabledByCrashGuard = true;
        return true;
      }
      // A newer app version gets a fresh attempt after removing the older version's marker.
      rmSync(file, { force: true });
    } catch {
      // Corrupt marker from a crash or interrupted write: disable for this version and rewrite so upgrade recovers.
      disabledByCrashGuard = true;
      writeCrashMarker(file);
      return true;
    }
    return false;
  };

  const isEligible = (): boolean => {
    if (getPlatform() !== "darwin") return false;
    if (isDisabledByEnv(env)) return false;
    if (!isMacOS26GlassVersion(getSystemVersion())) return false;
    if (inspectCrashGuard()) return false;
    return true;
  };

  const runGuarded = (call: (lib: MenubarGlassNativeLibrary) => number): boolean => {
    if (!isEligible()) return false;
    const file = markerPath();
    if (file && !writeCrashMarker(file)) return false;
    try {
      if (!loaded) {
        loaded = true;
        library = loadLibrary();
      }
      if (!library) return false;
      return call(library) === 1;
    } catch {
      return false;
    } finally {
      if (file) {
        try {
          rmSync(file, { force: true });
        } catch {
          // Best-effort cleanup after a non-crashing return.
        }
      }
    }
  };

  return {
    isEligible,
    attach(window: BrowserWindow, cornerRadius = POPOVER_GLASS_CORNER_RADIUS): boolean {
      const identity = readWindowIdentity(window);
      if (!identity) return false;
      return runGuarded((lib) =>
        lib.attach(identity.viewHandle, identity.windowNumber, cornerRadius, GLASS_STYLE_REGULAR),
      );
    },
    detach(window: BrowserWindow): boolean {
      const identity = readWindowIdentity(window);
      if (!identity) return false;
      return runGuarded((lib) => lib.detach(identity.viewHandle, identity.windowNumber));
    },
  };
}
