import type { App, Session, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { installDesktopPermissions } from "./desktop-permissions";

function permissionSession() {
  return {
    setPermissionCheckHandler: vi.fn<Session["setPermissionCheckHandler"]>(),
    setPermissionRequestHandler: vi.fn<Session["setPermissionRequestHandler"]>(),
    setDevicePermissionHandler: vi.fn<Session["setDevicePermissionHandler"]>(),
    setDisplayMediaRequestHandler: vi.fn<Session["setDisplayMediaRequestHandler"]>(),
  };
}

it("denies permission checks and requests outside the main renderer's copy controls", () => {
  const browserSession = permissionSession();
  const other = permissionSession();
  const main = { session: browserSession } as unknown as WebContents;
  const preview = { session: other } as unknown as WebContents;
  const on = vi.fn();
  installDesktopPermissions(
    { on } as Pick<App, "on">,
    () => main,
    undefined,
    browserSession as unknown as Session,
  );
  const [event, onCreated] = on.mock.calls[0]!;
  expect(event).toBe("web-contents-created");
  onCreated({}, main);
  onCreated({}, preview);

  const origin = "app://bundle";
  const request = { requestingUrl: origin + "/index.html", isMainFrame: true };
  const check = browserSession.setPermissionCheckHandler.mock.calls[0]![0]!;
  const ask = browserSession.setPermissionRequestHandler.mock.calls[0]![0]!;
  const reply = vi.fn();
  for (const permission of ["media", "clipboard-read", "notifications", "openExternal"] as const) {
    expect(check(main, permission, origin, request)).toBe(false);
    ask(main, permission, reply, request);
    expect(reply).toHaveBeenLastCalledWith(false);
  }

  expect(check(main, "clipboard-sanitized-write", origin, request)).toBe(true);
  ask(main, "clipboard-sanitized-write", reply, request);
  expect(reply).toHaveBeenLastCalledWith(true);
  for (const details of [
    { ...request, isMainFrame: false },
    { ...request, requestingUrl: "https://fixture.test/" },
  ]) {
    expect(check(main, "clipboard-sanitized-write", origin, details)).toBe(false);
    ask(main, "clipboard-sanitized-write", reply, details);
    expect(reply).toHaveBeenLastCalledWith(false);
  }
  expect(check(null, "clipboard-sanitized-write", origin, request)).toBe(false);
  expect(browserSession.setPermissionCheckHandler).toHaveBeenCalledTimes(1);
  const checkPreview = other.setPermissionCheckHandler.mock.calls[0]![0]!;
  expect(checkPreview(preview, "clipboard-sanitized-write", origin, request)).toBe(false);
  const askPreview = other.setPermissionRequestHandler.mock.calls[0]![0]!;
  askPreview(preview, "media", reply, request);
  expect(reply).toHaveBeenLastCalledWith(false);
  const device = other.setDevicePermissionHandler.mock.calls[0]![0]!;
  expect(device({} as Parameters<typeof device>[0])).toBe(false);
  const capture = other.setDisplayMediaRequestHandler.mock.calls[0]![0]!;
  const captureReply = vi.fn();
  capture({ videoRequested: true } as Parameters<typeof capture>[0], captureReply);
  expect(captureReply).toHaveBeenCalledExactlyOnceWith(null);
});
