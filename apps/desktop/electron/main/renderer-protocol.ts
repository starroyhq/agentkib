import { readFile } from "node:fs/promises";
import path from "node:path";
import { app, protocol } from "electron";
import { LOCAL_PREVIEW_FRAME_SOURCES } from "./live-preview-frames";

export async function registerRendererProtocol(): Promise<void> {
  const rendererRoot = path.resolve(app.getAppPath(), "dist");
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
