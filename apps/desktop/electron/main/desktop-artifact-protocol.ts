import type { Protocol } from "electron";

const scheme = "agentkib-artifact";
const host = "preview";
export const DESKTOP_ARTIFACT_ORIGIN = `${scheme}://${host}`;
export const desktopArtifactScheme = {
  scheme,
  privileges: {
    standard: true,
    secure: true,
    corsEnabled: true,
    supportFetchAPI: true,
    stream: true,
  },
};

export function registerDesktopArtifactProtocol(
  protocol: Pick<Protocol, "handle">,
  origin: () => string | undefined,
) {
  protocol.handle(scheme, (request) => desktopArtifactResponse(request, origin()));
}

/** Forward only ticketed desktop artifact reads to the current isolated listener. */
export async function desktopArtifactResponse(request: Request, origin: string | undefined) {
  const url = new URL(request.url);
  if (
    url.protocol !== `${scheme}:` ||
    url.host !== host ||
    url.username ||
    url.password ||
    !/^\/p\/[A-Za-z0-9_-]{32}\/[^/]/.test(url.pathname)
  )
    return new Response("Not found", { status: 404 });
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method))
    return new Response("Method not allowed", { status: 405 });
  if (!origin || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin))
    return new Response("Preview unavailable", { status: 503 });

  const headers = new Headers();
  for (const name of [
    "origin",
    "range",
    "if-range",
    "access-control-request-method",
    "access-control-request-headers",
  ]) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  try {
    return await fetch(`${origin}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      redirect: "error",
      signal: request.signal,
    });
  } catch {
    return new Response("Preview unavailable", { status: 503 });
  }
}
