// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { DesktopLivePreview } from "./desktop-live-preview";
import { registerRendererProtocol, rendererContentSecurityPolicy } from "./renderer-protocol";

const electron = vi.hoisted(() => ({ getAppPath: vi.fn(), handle: vi.fn() }));
vi.mock("electron", () => ({
  app: { getAppPath: electron.getAppPath },
  protocol: { handle: electron.handle },
}));

it("serves a locked-down bundle, one active artifact origin and an opaque preview ticket", async () => {
  const directory = await mkdtemp(join(tmpdir(), "agentkib-renderer-protocol-"));
  try {
    const dist = join(directory, "dist");
    await mkdir(dist);
    await writeFile(join(dist, "index.html"), "<!doctype html><title>Renderer</title>");
    await writeFile(join(dist, "main.js"), "void 0;");
    electron.getAppPath.mockReturnValue(directory);
    const preview = new DesktopLivePreview();
    const artifactOrigin = vi.fn(async () => "http://127.0.0.1:52143");
    await registerRendererProtocol(preview, artifactOrigin);
    const [scheme, handle] = electron.handle.mock.lastCall!;
    expect(scheme).toBe("app");
    const response = (url: string) => handle(new Request(url)) as Promise<Response>;
    const document = await response("app://bundle/index.html");
    const csp = document.headers.get("content-security-policy")!.split("; ");
    expect(csp).toEqual(
      expect.arrayContaining([
        "base-uri 'none'",
        "form-action 'none'",
        "frame-ancestors 'none'",
        "object-src 'none'",
        "script-src 'self'",
        "connect-src 'self'",
        "frame-src app://live-preview http://127.0.0.1:52143",
        "img-src 'self' data: blob: http://127.0.0.1:52143",
        "media-src blob: http://127.0.0.1:52143",
      ]),
    );
    expect(csp.join(" ")).not.toContain("*");
    expect(await document.text()).toContain("Renderer");
    expect((await response("app://bundle/main.js")).status).toBe(200);
    expect(artifactOrigin).toHaveBeenCalledOnce();

    expect(() => preview.open("https://example.com", () => true)).toThrow();
    expect(() => preview.open("52143", () => false)).toThrow();
    const ticket = preview.open("http://127.0.0.1:5173/?first=1&second=2", () => true);
    expect(ticket).toMatch(/^app:\/\/live-preview\/[\w-]{32}$/);
    const frame = await response(ticket);
    expect(frame.headers.get("content-security-policy")).toContain(
      "frame-src http://localhost:5173;",
    );
    expect(await frame.text()).toContain('src="http://localhost:5173/?first=1&amp;second=2"');
    const defaultPort = await response(preview.open("80", () => true));
    expect(defaultPort.headers.get("content-security-policy")).toContain(
      "frame-src http://localhost:80;",
    );
    expect((await response("app://live-preview/unknown")).status).toBe(404);
    expect((await response(`${ticket}?origin=http://localhost:5174`)).status).toBe(404);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("keeps the renderer accessible if the artifact service could not start", () => {
  expect(rendererContentSecurityPolicy()).toContain("frame-src app://live-preview;");
  expect(rendererContentSecurityPolicy("http://localhost:*")).toBe(rendererContentSecurityPolicy());
});
