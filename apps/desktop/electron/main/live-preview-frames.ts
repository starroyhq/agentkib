import type {
  HeadersReceivedResponse,
  OnHeadersReceivedListenerDetails,
  Session,
  WebContents,
  WebFrameMain,
} from "electron";

type FrameResponseDetails = Pick<
  OnHeadersReceivedListenerDetails,
  "url" | "resourceType" | "frame" | "webContents" | "responseHeaders"
>;
type AllowsFrame = (parent: WebFrameMain, destination: URL) => boolean;

/**
 * Many local servers forbid framing by default (Django and Rails send X-Frame-Options). The web
 * preview can show the selected origin. Frames inside the page keep their own protection.
 */
export function allowLocalPreviewFraming(
  session: Pick<Session, "webRequest">,
  isPreviewWindow: (contents: WebContents) => boolean,
  allowsFrame: AllowsFrame,
): void {
  // Electron allows one listener per event: this is the session's only onHeadersReceived.
  // An unspecified port in these patterns matches every port.
  session.webRequest.onHeadersReceived(
    { urls: ["http://localhost/*", "https://localhost/*"] },
    (details, callback) =>
      callback(localPreviewFrameResponse(details, isPreviewWindow, allowsFrame)),
  );
}

export function localPreviewFrameResponse(
  details: FrameResponseDetails,
  isPreviewWindow: (contents: WebContents) => boolean,
  allowsFrame: AllowsFrame,
): HeadersReceivedResponse {
  // details.frame is the frame receiving the document.
  const parent = details.frame?.parent;
  if (
    details.resourceType !== "subFrame" ||
    !details.responseHeaders ||
    !parent ||
    !details.webContents ||
    !isPreviewWindow(details.webContents) ||
    !URL.canParse(details.url)
  )
    return {};
  const destination = new URL(details.url);
  if (destination.hostname !== "localhost" || !allowsFrame(parent, destination)) return {};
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
