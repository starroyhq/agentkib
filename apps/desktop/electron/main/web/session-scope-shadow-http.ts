import { REMOTE_ERROR_CODES, REMOTE_ROUTE } from "@agentkib/runtime-protocol";
import { snapshotField } from "./catalog-stream";
import type { SessionScopeShadow, ShadowScopeOperation } from "./session-scope-shadow";

const operations = new Map<string, ShadowScopeOperation>([
  [REMOTE_ROUTE.readState, "read-state"],
  [REMOTE_ROUTE.live, "live"],
  [REMOTE_ROUTE.managedCapabilities, "capabilities"],
  [REMOTE_ROUTE.events, "events"],
  [REMOTE_ROUTE.sessionImages, "session-image"],
]);
const denials = new Set<unknown>([
  REMOTE_ERROR_CODES.accessChanged,
  REMOTE_ERROR_CODES.accessEnded,
  REMOTE_ERROR_CODES.accountLoginRequired,
  REMOTE_ERROR_CODES.accountLoginUnavailable,
  REMOTE_ERROR_CODES.permissionDenied,
  REMOTE_ERROR_CODES.staleBoot,
  REMOTE_ERROR_CODES.workspaceNotAuthorized,
]);

function exactQuery(url: URL, keys: string[]): boolean {
  return (
    [...url.searchParams.keys()].every((key) => keys.includes(key)) &&
    keys.every((key) => url.searchParams.getAll(key).length === 1)
  );
}

function validField(value: string | null, max = 256): value is string {
  return (
    typeof value === "string" &&
    !!value.trim() &&
    value.length <= max &&
    [...value].every((character) => character.charCodeAt(0) > 0x1f)
  );
}

/** Only well-formed requests for the five enrolled GET routes generate a shadow request. */
function shadowReadInput(
  path: string,
  url: URL,
): { operation: ShadowScopeOperation; sessionId: string } | undefined {
  const operation = operations.get(path);
  const sessionId = url.searchParams.get("sessionId");
  if (!operation || !validField(sessionId)) return;
  if (operation === "read-state" && !exactQuery(url, ["sessionId"])) return;
  if (operation === "events") {
    const limit = Number(url.searchParams.get("limit") || 50);
    const cursor = url.searchParams.get("cursor");
    if (!Number.isInteger(limit) || limit < 1 || limit > 50 || (cursor && cursor.length > 1024))
      return;
  }
  if (
    operation === "session-image" &&
    (!exactQuery(url, ["sessionId", "imageId"]) ||
      !validField(url.searchParams.get("imageId"), 512))
  )
    return;
  return { operation, sessionId };
}

function allCapabilitiesDenied(data: unknown): boolean {
  const features = snapshotField(data, "features");
  if (!features || typeof features !== "object" || Array.isArray(features)) return false;
  const entries = Object.values(features);
  return (
    entries.length > 0 &&
    entries.every(
      (entry) =>
        snapshotField(entry, "available") === false &&
        snapshotField(entry, "reason") === REMOTE_ERROR_CODES.permissionDenied,
    )
  );
}

export function shadowCurrentDecision(
  status: number,
  data: unknown,
  capabilitiesOutsideScope = false,
): boolean | undefined {
  if (denials.has(snapshotField(data, "error"))) return false;
  if (status < 200 || status >= 300) return;
  // In-scope read-only devices can also have no controls. Use the route's
  // existing workspace check to distinguish the legacy out-of-scope reply.
  if (status === 200 && capabilitiesOutsideScope && allCapabilitiesDenied(data)) return false;
  return !(
    snapshotField(data, "status") === "unavailable" &&
    snapshotField(data, "reason") === REMOTE_ERROR_CODES.workspaceNotAuthorized
  );
}

export function beginShadowRead(
  shadow: SessionScopeShadow | undefined,
  key: object,
  path: string,
  url: URL,
  authorize: () => {
    stamp: string;
    workspaces: readonly string[] | undefined;
    allRegistered: boolean;
    codexOnly: boolean;
    lan: boolean;
  },
): void {
  const candidate = shadow && shadowReadInput(path, url);
  if (!shadow || !candidate) return;
  shadow.begin(key, candidate.operation, candidate.sessionId, () => {
    const { stamp, workspaces, allRegistered, codexOnly, lan } = authorize();
    const lanCapabilities = lan && candidate.operation === "capabilities";
    const lanRegistered =
      lanCapabilities ||
      (lan && (candidate.operation === "live" || candidate.operation === "events"));
    return {
      stamp,
      tier: lan ? "lan" : allRegistered ? "full" : "allowlist",
      claim: {
        workspaces: allRegistered || lanRegistered ? "registered" : (workspaces ?? []),
        ...(codexOnly || lanCapabilities ? { agents: ["codex"] } : {}),
      },
    };
  });
}
