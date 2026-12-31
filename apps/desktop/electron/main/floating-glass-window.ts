import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { app, type BrowserWindow, type BrowserWindowConstructorOptions } from "electron";
import type * as Koffi from "koffi";
import { POPOVER_GLASS_CORNER_RADIUS, type LiquidGlassSettings } from "../api";

export { POPOVER_GLASS_CORNER_RADIUS };

/** Setting this environment variable to "1" or "true" disables native Liquid Glass. */
export const POPOVER_GLASS_DISABLE_ENV = "AGENTKIB_DISABLE_MENUBAR_GLASS";

const CRASH_GUARD_FILENAME = "menubar-glass-probe.json";
const PREFERENCES_FILENAME = "liquid-glass-preferences.json";
const GLASS_STYLE_REGULAR = 0;

/** Native surface material applied to frameless floating windows on macOS and Windows. */
export type FloatingWindowMaterial = "glass" | "vibrancy" | "acrylic" | "solid";

export type FloatingWindowKind = "glass" | "standard";

export function floatingWindowKind(material: FloatingWindowMaterial): FloatingWindowKind {
  return material === "glass" ? "glass" : "standard";
}

/**
 * Keeps Windows on solid D22 backgrounds until frameless Acrylic is verified on a real
 * Windows 11 22H2+ interactive desktop; flip to `true` after real-machine verification.
 */
export const WINDOWS_ACRYLIC_ENABLED = false;

/** Windows 11 22H2 (build 22621+) is required for Electron's acrylic backgroundMaterial. */
export function isWindows11AcrylicSupported(release: string): boolean {
  const [major = 0, _minor = 0, build = 0] = release
    .split(".")
    .map((part) => Number.parseInt(part, 10));
  return major > 10 || (major === 10 && build >= 22621);
}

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

/**
 * Chooses the native material tier for a floating window (macOS / Windows), stepping down to
 * solid on GPU process crash, accessibility flags, or when Windows Acrylic is gated off, and
 * honoring the user's Liquid Glass toggle on macOS 26+.
 */
export function resolveFloatingWindowMaterial(options: {
  platform: NodeJS.Platform;
  osRelease: string;
  systemVersion?: string;
  reducedTransparency: boolean;
  highContrast: boolean;
  forcedColors: boolean;
  gpuCrashed?: boolean;
  glassAvailable?: boolean;
  liquidGlassEnabled?: boolean;
  windowsAcrylicEnabled?: boolean;
}): FloatingWindowMaterial {
  if (
    options.gpuCrashed ||
    options.reducedTransparency ||
    options.highContrast ||
    options.forcedColors
  ) {
    return "solid";
  }
  if (options.platform === "darwin") {
    if (
      (options.liquidGlassEnabled ?? true) &&
      options.glassAvailable &&
      isMacOS26GlassVersion(options.systemVersion ?? "")
    ) {
      return "glass";
    }
    return "vibrancy";
  }
  if (
    options.platform === "win32" &&
    (options.windowsAcrylicEnabled ?? WINDOWS_ACRYLIC_ENABLED) &&
    isWindows11AcrylicSupported(options.osRelease)
  ) {
    return "acrylic";
  }
  return "solid";
}

/** Builds BrowserWindow constructor surface parameters for any frameless floating window. */
export function floatingWindowMaterialOptions(options: {
  material: FloatingWindowMaterial;
  dark: boolean;
  solidLightBackground: string;
  solidDarkBackground: string;
}): Partial<BrowserWindowConstructorOptions> {
  const kind = floatingWindowKind(options.material);
  if (kind === "glass") {
    return {
      transparent: true,
      roundedCorners: false,
      backgroundColor: "#00000000",
    };
  }
  const solidBackground = options.dark ? options.solidDarkBackground : options.solidLightBackground;
  return {
    roundedCorners: true,
    backgroundColor: options.material === "solid" ? solidBackground : "#00000000",
    ...(options.material === "vibrancy"
      ? { vibrancy: "popover" as const, visualEffectState: "active" as const }
      : {}),
    ...(options.material === "acrylic" ? { backgroundMaterial: "acrylic" as const } : {}),
  };
}

export interface WindowGlassNativeLibrary {
  attach(viewHandle: bigint, windowNumber: number, cornerRadius: number, style: number): number;
  detach(viewHandle: bigint, windowNumber: number): number;
}

export interface MacWindowGlassBridge {
  /** Whether native macOS 26 Liquid Glass is eligible to attempt (before loading the dylib). */
  isEligible(): boolean;
  /** Synchronously attaches NSGlassEffectView to a floating window's root contentView. */
  attach(window: BrowserWindow, cornerRadius?: number): boolean;
  /** Synchronously detaches NSGlassEffectView from a floating window's root contentView. */
  detach(window: BrowserWindow): boolean;
}

export interface WindowGlassBridgeOptions {
  platform?: NodeJS.Platform;
  systemVersion?: () => string;
  env?: NodeJS.ProcessEnv;
  appVersion?: () => string;
  userDataDir?: () => string | undefined;
  loadLibrary?: () => WindowGlassNativeLibrary | undefined;
}

function defaultUserDataDir(): string | undefined {
  try {
    return typeof app.getPath === "function" ? app.getPath("userData") : undefined;
  } catch {
    return undefined;
  }
}

function defaultUserDataDirForWrite(): string | undefined {
  return typeof app.getPath === "function" ? app.getPath("userData") : undefined;
}

function defaultAppVersion(): string {
  try {
    return typeof app.getVersion === "function" ? app.getVersion() : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function loadPackagedOrLocalLibrary(): WindowGlassNativeLibrary | undefined {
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
 * Loads and guards the minimal macOS 26 Liquid Glass dylib for any floating BrowserWindow:
 * - Never loads the dylib below macOS 26 (checked via process.getSystemVersion()) or when opted out.
 * - Writes a JS crash-guard marker in userData before each native call and clears it on return;
 *   if a previous run of the same app version left the marker behind, glass stays disabled for that version.
 * - Reads window handle and windowNumber freshly per call, never caching raw pointers.
 */
export function createMacWindowGlassBridge(
  options: WindowGlassBridgeOptions = {},
): MacWindowGlassBridge {
  const getPlatform = () => options.platform ?? process.platform;
  const getSystemVersion = options.systemVersion ?? currentSystemVersion;
  const env = options.env ?? process.env;
  const getAppVersion = options.appVersion ?? defaultAppVersion;
  const getUserDataDir = options.userDataDir ?? defaultUserDataDir;
  const loadLibrary = options.loadLibrary ?? loadPackagedOrLocalLibrary;

  let initializedCrashGuard = false;
  let disabledByCrashGuard = false;
  let loaded = false;
  let library: WindowGlassNativeLibrary | undefined;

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
        disabledByCrashGuard = true;
        writeCrashMarker(file);
        return true;
      }
      if (version === getAppVersion()) {
        disabledByCrashGuard = true;
        return true;
      }
      rmSync(file, { force: true });
    } catch {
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

  const runGuarded = (call: (lib: WindowGlassNativeLibrary) => number): boolean => {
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

export interface LiquidGlassPreferencesStore {
  isEnabled(): boolean;
  setEnabled(enabled: boolean): void;
  resolve(state: {
    supported: boolean;
    reducedTransparency: boolean;
    highContrast: boolean;
    forcedColors: boolean;
    gpuCrashed: boolean;
  }): LiquidGlassSettings;
}

/**
 * Persists the user's Liquid Glass (Beta) toggle under userData. Defaults to enabled on
 * eligible macOS 26+ hosts so existing native menu bar glass stays active out of the box.
 */
export function createLiquidGlassPreferencesStore(
  options: { userDataDir?: () => string | undefined } = {},
): LiquidGlassPreferencesStore {
  const getUserDataDir = options.userDataDir ?? defaultUserDataDir;
  const getWriteUserDataDir = options.userDataDir ?? defaultUserDataDirForWrite;
  let loaded = false;
  let storedEnabled: boolean | undefined;

  const filePath = (): string | undefined => {
    const dir = getUserDataDir();
    return dir ? path.join(dir, PREFERENCES_FILENAME) : undefined;
  };

  const writeFilePath = (): string | undefined => {
    const dir = getWriteUserDataDir();
    return dir ? path.join(dir, PREFERENCES_FILENAME) : undefined;
  };

  const ensureLoaded = () => {
    if (loaded) return;
    loaded = true;
    const file = filePath();
    if (!file || !existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof (parsed as { enabled?: unknown }).enabled === "boolean"
      ) {
        storedEnabled = (parsed as { enabled: boolean }).enabled;
      }
    } catch {
      storedEnabled = undefined;
    }
  };

  return {
    isEnabled(): boolean {
      ensureLoaded();
      return storedEnabled ?? true;
    },
    setEnabled(enabled: boolean): void {
      ensureLoaded();
      const next = Boolean(enabled);
      const file = writeFilePath();
      if (file) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify({ enabled: next }), "utf8");
      }
      storedEnabled = next;
    },
    resolve(state): LiquidGlassSettings {
      const enabled = state.supported ? this.isEnabled() : false;
      const active =
        state.supported &&
        enabled &&
        !state.reducedTransparency &&
        !state.highContrast &&
        !state.forcedColors &&
        !state.gpuCrashed;
      return {
        supported: state.supported,
        enabled,
        active,
      };
    },
  };
}
