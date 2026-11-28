import { readFile } from "node:fs/promises";
import path from "node:path";
import type {
  HeadersReceivedResponse,
  OnHeadersReceivedListenerDetails,
  Protocol,
  Session,
  WebContents,
} from "electron";

/** Where the conversation's web preview frames pages directly (renderer live-preview.tsx). */
export const LOCAL_PREVIEW_FRAME_SOURCES = "http://localhost:* https://localhost:*";

type FrameResponseDetails = Pick<
  OnHeadersReceivedListenerDetails,
  "url" | "resourceType" | "frame" | "webContents" | "responseHeaders"
>;

/**
 * Many local servers forbid framing by default (Django and Rails send X-Frame-Options). The web
 * preview still shows them, but only a localhost document framed directly by the main window:
 * frames inside that page keep their protection.
 */
export function allowLocalPreviewFraming(
  session: Pick<Session, "webRequest">,
  isPreviewWindow: (contents: WebContents) => boolean,
): void {
  // Electron allows one listener per event: this is the session's only onHeadersReceived.
  // An unspecified port in these patterns matches every port.
  session.webRequest.onHeadersReceived(
    { urls: ["http://localhost/*", "https://localhost/*"] },
    (details, callback) => callback(localPreviewFrameResponse(details, isPreviewWindow)),
  );
}

export function localPreviewFrameResponse(
  details: FrameResponseDetails,
  isPreviewWindow: (contents: WebContents) => boolean,
): HeadersReceivedResponse {
  // details.frame is the frame receiving the document.
  const parent = details.frame?.parent;
  if (
    details.resourceType !== "subFrame" ||
    !details.responseHeaders ||
    !parent ||
    parent.parent ||
    !details.webContents ||
    !isPreviewWindow(details.webContents) ||
    hostname(details.url) !== "localhost"
  )
    return {};
  const responseHeaders = framableHeaders(details.responseHeaders);
  return responseHeaders ? { responseHeaders } : {};
}

/** These headers without X-Frame-Options and CSP frame-ancestors; undefined if neither is present. */
export function framableHeaders(
  headers: Record<string, string[]>,
): Record<string, string[]> | undefined {
  let changed = false;
  const result: Record<string, string[]> = {};
  for (const [name, values] of Object.entries(headers)) {
    const header = name.toLowerCase();
    if (header === "x-frame-options") {
      changed = true;
      continue;
    }
    if (header !== "content-security-policy") {
      result[name] = values;
      continue;
    }
    const policies = values.map(withoutFrameAncestors);
    if (policies.some((policy, index) => policy !== values[index])) changed = true;
    const kept = policies.filter(Boolean);
    if (kept.length) result[name] = kept;
  }
  return changed ? result : undefined;
}

const FRAME_ANCESTORS = /(?:^|[;,])\s*frame-ancestors(?:[\s;,]|$)/i;

/**
 * One CSP header value without its frame-ancestors directives; "" when nothing else remains.
 * A value is a comma-separated list of policies, each a semicolon-separated list.
 */
export function withoutFrameAncestors(value: string): string {
  if (!FRAME_ANCESTORS.test(value)) return value;
  return value
    .split(",")
    .map((policy) =>
      policy
        .split(";")
        .filter(
          (directive) => directive.trim().split(/\s/, 1)[0]!.toLowerCase() !== "frame-ancestors",
        )
        .join(";")
        .trim(),
    )
    .filter((policy) => policy.replaceAll(";", "").trim())
    .join(", ");
}

function hostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

export async function registerRendererProtocol(
  protocol: Pick<Protocol, "handle">,
  rendererRoot: string,
): Promise<void> {
  await protocol.handle("app", async (request) => {
    const url = new URL(request.url);
    if (url.host !== "bundle") return new Response("Not found", { status: 404 });

    const relativePath = decodeURIComponent(url.pathname).replace(/^\/+/, "") || "index.html";
    let assetPath = path.resolve(rendererRoot, relativePath);
    if (!isWithin(rendererRoot, assetPath)) return new Response("Forbidden", { status: 403 });

    let contents: Buffer;
    try {
      contents = await readFile(assetPath);
    } catch {
      // 路由走 hash history，只有无扩展名的路径才可能是页面入口。缺失的脚本、样式等
      // 资源直接 404，否则会以 200 + HTML 返回，报错变成难以排查的语法错误。
      if (path.extname(relativePath)) return new Response("Not found", { status: 404 });
      assetPath = path.join(rendererRoot, "index.html");
      contents = await readFile(assetPath);
    }

    return new Response(contents as unknown as BodyInit, {
      headers: {
        "content-type": contentType(assetPath),
        "content-security-policy": `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:*; media-src blob: http://127.0.0.1:*; frame-src http://127.0.0.1:* ${LOCAL_PREVIEW_FRAME_SOURCES}; font-src 'self' data:; connect-src 'self'; object-src 'none'`,
      },
    });
  });
}

function isWithin(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

function contentType(filePath: string): string {
  switch (path.extname(filePath)) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".woff2":
      return "font/woff2";
    default:
      return "application/octet-stream";
  }
}
