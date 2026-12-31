import {
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT,
  REMOTE_ROUTE,
} from "@agentkib/runtime-protocol";
import { RuntimeRequestError } from "../runtime-host";
import { snapshotField } from "./catalog-stream";
import { HttpError } from "./http-error";
import { classifyHistoryReadReason, readStateFailure } from "./read-request-errors";
import { ScopedSessionReadError } from "./session-read-exit";

// Scoped capability compatibility for paired devices with a workspace allowlist.
export function preservesCapabilityResponse(
  route: string,
  tier: "allowlist" | "full" | "lan",
): boolean {
  return (
    tier === "allowlist" &&
    (route === REMOTE_ROUTE.managedCapabilities || route === REMOTE_ROUTE.codexCapabilities)
  );
}

/** Check the original grant before relying on any result or failure of a scope read. */
export async function withCurrentReadGrant<T>(
  authorize: () => void,
  read: () => T | Promise<T>,
): Promise<T> {
  authorize();
  try {
    return await read();
  } finally {
    authorize();
  }
}

interface SessionReadAccess<Device extends { id: string }> {
  grant(): Device;
  boot(): string;
  readerScope(): string;
  workspace(): Promise<string>;
  allowed(workspace: string, device: Device): boolean;
  request(params: Record<string, unknown>): Promise<unknown>;
}

function verifySameGrant<Device extends { id: string }>(access: SessionReadAccess<Device>) {
  const device = access.grant();
  const boot = access.boot();
  const readerScope = access.readerScope();
  const check = () => {
    const current = access.grant();
    if (current.id !== device.id) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessEnded);
    if (access.boot() !== boot) throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
    if (access.readerScope() !== readerScope)
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
    return current;
  };
  return { check, readerScope };
}

export function mapScopeFailure(
  error: unknown,
  scopeChanged = HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged),
  restricted = false,
): unknown {
  if (!(error instanceof ScopedSessionReadError)) return error;
  switch (error.refusal) {
    case "refused":
      return HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    case "scope-unavailable":
      if (restricted) return HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
      return scopeChanged;
    case "scope-changed":
      return scopeChanged;
    case "access-changed":
      return HttpError.fromContract(REMOTE_ERROR_CONTRACT.accessChanged);
    case "stale-boot":
      return HttpError.fromContract(REMOTE_ERROR_CONTRACT.staleBoot);
  }
}

export function mapTimelineScopeFailure(
  error: unknown,
  live: boolean,
  lan: boolean,
  restricted: boolean,
): unknown {
  // LAN historically lets the native reader report failures for unavailable sessions.
  if (lan && error instanceof ScopedSessionReadError && error.refusal === "refused") {
    const { code, http } = REMOTE_ERROR_CONTRACT.requestFailed;
    if (live) return new HttpError(http.status, code);
    const { category, retry } = classifyHistoryReadReason(undefined);
    return new HttpError(
      http.status,
      code,
      undefined,
      REMOTE_ERROR_CODES.historyReadFailed,
      category,
      retry,
    );
  }
  return mapScopeFailure(error, undefined, restricted);
}

export function mapReadStateFailure(error: unknown): never {
  const mapped = readStateFailure(error);
  if (mapped) throw new HttpError(mapped[0], mapped[1]);
  throw error;
}

export async function legacyReadState<Device extends { id: string }>(
  access: SessionReadAccess<Device>,
  request: Record<string, unknown>,
  update: boolean,
) {
  const { check, readerScope } = verifySameGrant(access);
  const workspaceId = await access.workspace();
  const recheck = async () => {
    check();
    const workspace = await access.workspace();
    const assertCurrent = () => {
      const current = check();
      if ((!update && workspace !== workspaceId) || !access.allowed(workspace, current))
        throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
    };
    assertCurrent();
    return assertCurrent;
  };
  check();
  let result: unknown;
  try {
    result = await access.request({ ...request, readerScope });
  } catch (error) {
    if (!update) await recheck();
    mapReadStateFailure(error);
  }
  return { result, assertCurrent: await recheck() };
}

const imageErrors = new Map<unknown, Parameters<typeof HttpError.fromContract>[0]>([
  [REMOTE_ERROR_CODES.sessionImageInvalid, REMOTE_ERROR_CONTRACT.invalidImageId],
  [REMOTE_ERROR_CODES.sessionImageUnavailable, REMOTE_ERROR_CONTRACT.imageUnavailable],
  [REMOTE_ERROR_CODES.sessionImageChanged, REMOTE_ERROR_CONTRACT.imageChanged],
  [REMOTE_ERROR_CODES.sessionImageTooLarge, REMOTE_ERROR_CONTRACT.imageTooLarge],
  [REMOTE_ERROR_CODES.sessionImageUnsupported, REMOTE_ERROR_CONTRACT.imageUnsupported],
]);

export function mapSessionImageFailure(error: unknown): never {
  const detail =
    error instanceof RuntimeRequestError ? snapshotField(error.data, "detail") : undefined;
  const mapped = imageErrors.get(
    typeof detail === "string" ? detail : error instanceof Error ? error.message : undefined,
  );
  if (mapped) throw HttpError.fromContract(mapped);
  if (error instanceof HttpError) throw error;
  throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.requestFailed);
}

const mediaErrors = new Map<unknown, Parameters<typeof HttpError.fromContract>[0]>([
  [REMOTE_ERROR_CODES.sessionMediaUnavailable, REMOTE_ERROR_CONTRACT.sessionMediaUnavailable],
  [REMOTE_ERROR_CODES.sessionMediaChanged, REMOTE_ERROR_CONTRACT.sessionMediaChanged],
  [REMOTE_ERROR_CODES.sessionMediaInvalid, REMOTE_ERROR_CONTRACT.sessionMediaInvalid],
  [REMOTE_ERROR_CODES.sessionMediaRangeInvalid, REMOTE_ERROR_CONTRACT.sessionMediaRangeInvalid],
  [REMOTE_ERROR_CODES.sessionMediaUnsupported, REMOTE_ERROR_CONTRACT.sessionMediaUnsupported],
]);

export function mapSessionMediaFailure(error: unknown): never {
  const detail =
    error instanceof RuntimeRequestError ? snapshotField(error.data, "detail") : undefined;
  const mapped = mediaErrors.get(
    typeof detail === "string" ? detail : error instanceof Error ? error.message : undefined,
  );
  if (mapped) throw HttpError.fromContract(mapped);
  if (error instanceof HttpError) throw error;
  throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.requestFailed);
}

export function imageScopeChanged() {
  return new HttpError(
    REMOTE_ERROR_CONTRACT.accessChanged.http.overrides.accessRevokedDuringRequest,
    REMOTE_ERROR_CODES.accessChanged,
  );
}

export async function legacySessionImage<Device extends { id: string }>(
  access: SessionReadAccess<Device>,
  request: Record<string, unknown>,
) {
  const { check } = verifySameGrant(access);
  const workspace = await access.workspace();
  check();
  let result: unknown;
  try {
    result = await access.request(request);
  } catch (error) {
    check();
    mapSessionImageFailure(error);
  }
  check();
  if (workspace !== (await access.workspace())) throw imageScopeChanged();
  const assertCurrent = () => {
    if (!access.allowed(workspace, check()))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  };
  assertCurrent();
  return { result, assertCurrent };
}

export async function legacySessionMedia<Device extends { id: string }>(
  access: SessionReadAccess<Device>,
  request: Record<string, unknown>,
) {
  const { check } = verifySameGrant(access);
  const workspace = await access.workspace();
  check();
  let result: unknown;
  try {
    result = await access.request(request);
  } catch (error) {
    check();
    mapSessionMediaFailure(error);
  }
  check();
  if (workspace !== (await access.workspace())) throw imageScopeChanged();
  const assertCurrent = () => {
    if (!access.allowed(workspace, check()))
      throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.workspaceNotAuthorized);
  };
  assertCurrent();
  return { result, assertCurrent };
}

export function sessionImage(result: unknown) {
  const image = result as { mimeType?: unknown; base64?: unknown } | null;
  if (
    !image ||
    typeof image.mimeType !== "string" ||
    !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(image.mimeType) ||
    typeof image.base64 !== "string" ||
    !image.base64.length ||
    image.base64.length > Math.ceil((8 * 1024 * 1024) / 3) * 4 ||
    image.base64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(image.base64) ||
    Buffer.byteLength(image.base64, "base64") > 8 * 1024 * 1024
  )
    throw HttpError.fromContract(REMOTE_ERROR_CONTRACT.invalidImageResponse);
  return { mimeType: image.mimeType, base64: image.base64 };
}
