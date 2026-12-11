// @vitest-environment node
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findDshDesktopApplication } from "../../../packages/backend/src/agents/dsh/dsh-managed-runtime";

vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  accessSync: vi.fn(),
  statSync: vi.fn(),
}));

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const home = path.resolve(path.sep, "dsh-fixture-home");
const systemApp = path.join("/Applications", "DeepSeek Harness.app");
const userApp = path.join(home, "Applications", "DeepSeek Harness.app");
const systemBinary = path.join(systemApp, "Contents", "MacOS", "DeepSeek Harness");
const userBinary = path.join(userApp, "Contents", "MacOS", "DeepSeek Harness");

function mockInstalledBinaries(...binaries: string[]) {
  vi.mocked(statSync, { partial: true }).mockImplementation((file) => {
    if (typeof file !== "string" || !binaries.includes(file))
      throw Object.assign(new Error("Fixture file missing"), { code: "ENOENT" });
    return { isFile: () => true };
  });
}

beforeEach(() => {
  Object.defineProperty(process, "platform", { ...originalPlatform, value: "darwin" });
  mockInstalledBinaries();
});

afterEach(() => {
  Object.defineProperty(process, "platform", originalPlatform);
  vi.mocked(accessSync).mockReset();
  vi.mocked(statSync).mockReset();
});

describe("DeepSeek Harness account application discovery", () => {
  it("prefers the system application bundle when both installs are executable", () => {
    mockInstalledBinaries(systemBinary, userBinary);
    expect(findDshDesktopApplication({ HOME: home })).toBe(systemApp);
    expect(accessSync).toHaveBeenCalledWith(systemBinary, constants.X_OK);
  });

  it("finds the user application bundle when the system application is absent", () => {
    mockInstalledBinaries(userBinary);
    expect(findDshDesktopApplication({ HOME: home })).toBe(userApp);
  });

  it("returns no application when neither install exists", () => {
    expect(findDshDesktopApplication({ HOME: home })).toBeUndefined();
    expect(accessSync).not.toHaveBeenCalled();
  });

  it("ignores a bundle whose executable is a directory", () => {
    vi.mocked(statSync, { partial: true }).mockReturnValueOnce({ isFile: () => false });
    expect(findDshDesktopApplication({ HOME: home })).toBeUndefined();
    expect(accessSync).not.toHaveBeenCalled();
  });

  it("continues to the user install when execute permission is denied for the system install", () => {
    mockInstalledBinaries(systemBinary, userBinary);
    vi.mocked(accessSync).mockImplementation((file) => {
      if (file === systemBinary)
        throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
    });
    expect(findDshDesktopApplication({ HOME: home })).toBe(userApp);
  });

  it("reports the application unavailable on an unexpected filesystem error", () => {
    vi.mocked(statSync).mockImplementation(() => {
      throw Object.assign(new Error("Fixture I/O error"), { code: "EIO" });
    });
    expect(findDshDesktopApplication({ HOME: home })).toBeUndefined();
  });

  it.each(["linux", "win32"])("does not probe desktop applications on %s", (platform) => {
    Object.defineProperty(process, "platform", { ...originalPlatform, value: platform });
    mockInstalledBinaries(systemBinary);
    expect(findDshDesktopApplication({ HOME: home })).toBeUndefined();
    expect(statSync).not.toHaveBeenCalled();
  });
});
