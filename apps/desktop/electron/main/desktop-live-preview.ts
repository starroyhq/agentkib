import { createHash, randomBytes } from "node:crypto";
import { parseLocalPreviewTarget } from "@agentkib/web-client";
import type { BrowserWindow } from "electron";
import type { IpcRegistrar } from "./ipc/registrar";
import { requireText } from "./ipc/validation";

export const DESKTOP_LIVE_PREVIEW_ORIGIN = "app://live-preview";
const MAX_OPEN_PREVIEWS = 32;
const SANDBOX = "allow-scripts allow-same-origin allow-forms allow-modals";
const STYLE = "html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block}";
const STYLE_HASH = createHash("sha256").update(STYLE).digest("base64");

/** Keeps the top-level renderer policy fixed while constraining each selected preview. */
export class DesktopLivePreview {
  #targets = new Map<string, URL>();

  register(
    handle: IpcRegistrar["handle"],
    getWindow: () => BrowserWindow | undefined,
    allowed: (port: number) => boolean,
  ): void {
    handle("agentkib:shell:prepare-live-preview", (event, value: unknown) => {
      const window = getWindow();
      if (!window || event.senderFrame !== window.webContents.mainFrame)
        throw new Error("Local preview requires the main renderer");
      return this.open(requireText(value, "url"), allowed);
    });
  }

  open(value: string, allowed: (port: number) => boolean): string {
    const target = parseLocalPreviewTarget(value);
    if (!target || !allowed(target.port)) throw new Error("Invalid local preview address");
    const ticket = randomBytes(24).toString("base64url");
    this.#targets.set(ticket, new URL(target.url));
    if (this.#targets.size > MAX_OPEN_PREVIEWS)
      this.#targets.delete(this.#targets.keys().next().value!);
    return `${DESKTOP_LIVE_PREVIEW_ORIGIN}/${ticket}`;
  }

  respondsTo(url: URL): boolean {
    return url.protocol === "app:" && url.host === "live-preview";
  }

  response(request: Request): Response {
    const target = request.method === "GET" ? this.#target(new URL(request.url)) : undefined;
    if (!target) return new Response("Not found", { status: 404 });
    const port = target.port || (target.protocol === "https:" ? "443" : "80");
    const src = target.href
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replaceAll("<", "&lt;");
    return new Response(
      `<!doctype html><meta charset="utf-8"><title>Local preview</title><style>${STYLE}</style><iframe title="Local preview" sandbox="${SANDBOX}" referrerpolicy="no-referrer" src="${src}"></iframe>`,
      {
        headers: {
          "cache-control": "no-store",
          "content-type": "text/html; charset=utf-8",
          "content-security-policy": [
            "default-src 'none'",
            `style-src 'sha256-${STYLE_HASH}'`,
            `frame-src ${target.protocol}//${target.hostname}:${port}`,
            "base-uri 'none'",
            "form-action 'none'",
            "frame-ancestors app://bundle",
          ].join("; "),
        },
      },
    );
  }

  allowsFrame(parent: string, destination: URL): boolean {
    return URL.canParse(parent) && this.#target(new URL(parent))?.origin === destination.origin;
  }

  clear(): void {
    this.#targets.clear();
  }

  #target(url: URL): URL | undefined {
    if (!this.respondsTo(url) || url.search) return;
    return this.#targets.get(url.pathname.slice(1));
  }
}
