// @vitest-environment node
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow, WebContents } from "electron";
import type { DesktopNotificationPermission } from "@agentkib/runtime-protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDesktopNotificationStartup } from "./desktop-notification-startup";
import { NotificationPolicyStore } from "./policy";

const markerIO = vi.hoisted(() => ({
  path: "",
  afterWrite: undefined as (() => Promise<void>) | undefined,
  beforeRemove: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async writeFile(...args: Parameters<typeof fs.writeFile>) {
      await fs.writeFile(...args);
      if (args[0] === markerIO.path) await markerIO.afterWrite?.();
    },
    async rm(...args: Parameters<typeof fs.rm>) {
      if (args[0] === markerIO.path) await markerIO.beforeRemove?.();
      await fs.rm(...args);
    },
  };
});

function barrier() {
  let release!: () => void;
  const reached = new Promise<void>((resolve) => (release = resolve));
  return { reached, release };
}

function mainWindow() {
  const events = new EventEmitter();
  let notify!: () => void;
  const notified = new Promise<void>((resolve) => (notify = resolve));
  const send = vi.fn(() => notify());
  const webContents = Object.assign(new EventEmitter(), { send }) as unknown as WebContents;
  let visible = false;
  const window = Object.assign(events, {
    webContents,
    isDestroyed: () => false,
    isVisible: () => visible,
    isMinimized: () => false,
  }) as unknown as BrowserWindow;
  return {
    window,
    webContents,
    send,
    notified,
    ready: () => events.emit("ready-to-show"),
    show() {
      visible = true;
      events.emit("show");
    },
    hide() {
      visible = false;
    },
  };
}

const marker = "notification-desktop-permission-requested";
let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "agentkib-test-notification-startup-"));
});

afterEach(async () => {
  markerIO.path = "";
  markerIO.afterWrite = undefined;
  markerIO.beforeRemove = undefined;
  await rm(directory, { recursive: true, force: true });
});

async function fixture(
  permission: DesktopNotificationPermission = "not-determined",
  result: DesktopNotificationPermission = "authorized",
  environment: NodeJS.ProcessEnv = {},
) {
  const policy = new NotificationPolicyStore(directory);
  await policy.initialize();
  const platform = {
    status: vi.fn<() => Promise<DesktopNotificationPermission>>().mockResolvedValue(permission),
    requestPermission: vi
      .fn<() => Promise<DesktopNotificationPermission>>()
      .mockResolvedValue(result),
  };
  const startup = createDesktopNotificationStartup({ policy, platform, environment });
  const main = mainWindow();
  startup.watchWindow(main.window);
  return {
    policy,
    platform,
    main,
    report: (ready: boolean) => startup.reportStartupReady(main.webContents, ready),
    reportFromOtherWindow: () => startup.reportStartupReady(mainWindow().webContents, true),
  };
}

it("waits for the main window and an unblocked signal from its own renderer", async () => {
  const { platform, main, report, reportFromOtherWindow } = await fixture();
  await report(true);
  expect(platform.status).not.toHaveBeenCalled();
  main.show();
  expect(platform.status).not.toHaveBeenCalled();
  await report(false);
  main.ready();
  await reportFromOtherWindow();
  expect(platform.status).not.toHaveBeenCalled();
  await report(true);
  expect(platform.requestPermission).toHaveBeenCalledOnce();
  expect(main.send).toHaveBeenCalledExactlyOnceWith("agentkib:notifications:permission-changed");
});

it("uses the earlier renderer signal when the ready window becomes visible", async () => {
  const { platform, main, report } = await fixture();
  await report(true);
  main.ready();
  expect(platform.status).not.toHaveBeenCalled();
  main.show();
  await main.notified;
  expect(platform.requestPermission).toHaveBeenCalledOnce();
});

it("rechecks visibility after reading permission and prompts when the window returns", async () => {
  const { platform, main, report } = await fixture();
  let finishStatus!: (status: DesktopNotificationPermission) => void;
  platform.status.mockImplementationOnce(() => new Promise((resolve) => (finishStatus = resolve)));
  main.ready();
  main.show();
  const check = report(true);
  main.hide();
  finishStatus("not-determined");
  await check;
  expect(platform.requestPermission).not.toHaveBeenCalled();
  expect(await readdir(directory)).toEqual([]);
  main.show();
  await main.notified;
  expect(main.send).toHaveBeenCalledOnce();
  expect(platform.requestPermission).toHaveBeenCalledOnce();
});

it("replays a ready signal received while removing an unused first-request marker", async () => {
  const { platform, main, report } = await fixture();
  const written = barrier();
  const finishWrite = barrier();
  const removing = barrier();
  const finishRemove = barrier();
  markerIO.path = join(directory, marker);
  markerIO.afterWrite = () => {
    written.release();
    return finishWrite.reached;
  };
  markerIO.beforeRemove = () => {
    removing.release();
    return finishRemove.reached;
  };
  main.ready();
  main.show();

  const initialCheck = report(true);
  await written.reached;
  await report(false);
  finishWrite.release();
  await removing.reached;
  await report(true);
  await report(true);
  expect(platform.requestPermission).not.toHaveBeenCalled();
  finishRemove.release();
  await initialCheck;

  expect(platform.status).toHaveBeenCalledTimes(2);
  expect(platform.requestPermission).toHaveBeenCalledOnce();
  expect(main.send).toHaveBeenCalledOnce();
  expect(await readdir(directory)).toEqual([marker]);
});

it.each(["authorized", "denied", "unsupported", "unknown"] as const)(
  "keeps the default intent without asking when the platform reports %s",
  async (permission) => {
    const { policy, platform, main, report } = await fixture(permission);
    main.ready();
    main.show();
    await report(true);
    expect(platform.status).toHaveBeenCalledOnce();
    expect(platform.requestPermission).not.toHaveBeenCalled();
    expect(policy.desktopEnabled()).toBe(true);
    expect(await readdir(directory)).toEqual([]);
  },
);

it("respects a saved off switch before looking up permission", async () => {
  await writeFile(join(directory, "notification-desktop.json"), '{"version":1,"enabled":false}');
  const { policy, platform, main, report } = await fixture();
  main.ready();
  main.show();
  await report(true);
  expect(policy.desktopEnabled()).toBe(false);
  expect(platform.status).not.toHaveBeenCalled();
  expect(platform.requestPermission).not.toHaveBeenCalled();
});

it("prompts once on upgrade even if macOS never records a decision", async () => {
  const prior =
    '{"version":1,"policy":{"enabled":false,"categories":{"approval":false,"question":true,"completed":true,"failed":true},"onlyAway":false,"quietHours":null}}';
  const shared = join(directory, "notification-policy.json");
  await writeFile(shared, prior);
  const { policy, platform, main, report } = await fixture("not-determined", "unknown");
  main.ready();
  main.show();
  await Promise.all([report(true), report(true)]);
  expect(platform.requestPermission).toHaveBeenCalledOnce();
  expect(policy.read()).toMatchObject({
    enabled: false,
    workerResults: false,
    categories: { approval: false },
  });
  expect(await readdir(directory)).toEqual([marker, "notification-policy.json"].sort());
  expect(await readFile(shared, "utf8")).toBe(prior);

  const restarted = await fixture();
  restarted.main.ready();
  restarted.main.show();
  await restarted.report(true);
  expect(restarted.platform.requestPermission).not.toHaveBeenCalled();
  expect(restarted.policy.desktopEnabled()).toBe(true);
});

it.each([
  { AGENTKIB_BENCHMARK_DATA_DIR: "/fixture/data" },
  { AGENTKIB_BENCHMARK_USER_DATA: "/fixture/profile" },
  { AGENTKIB_DEV_ISOLATED: "1" },
  { VITEST: "true" },
])("skips the native prompt in an isolated environment (%j)", async (environment) => {
  const { platform, main, report } = await fixture("not-determined", "authorized", environment);
  main.ready();
  main.show();
  await report(true);
  expect(platform.status).not.toHaveBeenCalled();
  expect(platform.requestPermission).not.toHaveBeenCalled();
  expect(await readdir(directory)).toEqual([]);
});
