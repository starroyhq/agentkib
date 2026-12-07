import {
  REMOTE_ERROR_CODES,
  REMOTE_ERROR_CONTRACT as errors,
  REMOTE_ROUTE,
  REMOTE_SESSION_HISTORY_PROJECTION_CONTRACT as contract,
  type HistoryProjectionAccess,
  type HistoryProjectionFeatures,
} from "@agentkib/runtime-protocol";
import { HttpError } from "../http-error";
import { runtimeReadDetail } from "../read-request-errors";
import { scopedSessionRead } from "./session-reads";
import { mapScopeFailure } from "../session-read-routes";
import { supportsScopedHttpReads, type ScopedSessionRead } from "../session-read-exit";
import type { RouteContext } from "../service-types";
import type { ConversationResponse } from "../conversation-transport";
import type { WebAccessService } from "../service";

export function historyProjectionAccess(svc: WebAccessService): HistoryProjectionAccess {
  const runtime = svc.options.scopeRuntime?.();
  if (!svc.options.sessionRequest || !supportsScopedHttpReads(runtime)) return {};
  const active = runtime?.capabilities;
  const outline = contract.outline.capability;
  const summary = contract.summary.capability;
  return {
    ...(active?.includes(outline) && { [outline]: true }),
    ...(active?.includes(summary) && { [summary]: true }),
  };
}

function fields(url: URL, outline: boolean) {
  const params = url.searchParams;
  const allowed = outline ? ["sessionId", "cursor"] : ["sessionId", "cursor", "section"];
  if ([...params.keys()].some((key) => !allowed.includes(key) || params.getAll(key).length > 1))
    throw HttpError.fromContract(errors.invalidHistoryRequest);
  const cursor = params.get("cursor");
  const section = params.get("section");
  if (cursor !== null && (!cursor || Buffer.byteLength(cursor) > contract.cursorBytes))
    throw HttpError.fromContract(errors.invalidCursor);
  if (
    (section !== null && section !== "changes" && section !== "sources") ||
    (!outline && cursor && !section)
  )
    throw HttpError.fromContract(errors.invalidHistoryRequest);
  return { ...(cursor && { cursor }), ...(section && { section }) };
}

export function isProjectedHistoryCursor(cursor: unknown): cursor is string {
  return typeof cursor === "string" && cursor.startsWith(contract.jumpCursorPrefix);
}

export async function underHistoryScope(
  svc: WebAccessService,
  res: ConversationResponse,
  hash: string,
  request: { sessionId: string; operation: string },
  existing?: ScopedSessionRead,
  expectedWorkspace?: string,
) {
  svc.grant(hash);
  const stamp = svc.grantStamp(hash);
  const pending =
    existing ?? (await scopedSessionRead(svc, res, hash, request.sessionId, true, false, true));
  if (!pending) throw HttpError.fromContract(errors.accessChanged);
  try {
    const read = await pending.execute((claim) =>
      svc.runtime(request, undefined, {
        ...claim,
        ...(expectedWorkspace && { expect: { workspaceId: expectedWorkspace } }),
      }),
    );
    read.assertCurrent();
    return read.result;
  } catch (error) {
    const mapped = mapScopeFailure(error);
    if (mapped instanceof HttpError) throw mapped;
    const detail = runtimeReadDetail(mapped);
    if (detail === REMOTE_ERROR_CODES.historyProjectionUnavailable)
      throw HttpError.fromContract(errors.historyProjectionUnavailable);
    if (detail === REMOTE_ERROR_CODES.historySourceStale)
      throw HttpError.fromContract(errors.historySourceStale);
    if (
      detail === REMOTE_ERROR_CODES.invalidCursor ||
      detail === REMOTE_ERROR_CODES.transcriptCursorInvalid
    )
      throw HttpError.fromContract(errors.invalidCursor);
    throw mapped;
  } finally {
    svc.grant(hash);
    if (stamp !== svc.grantStamp(hash)) throw HttpError.fromContract(errors.accessChanged);
  }
}

export async function readHistoryProjectionFeatures(
  svc: WebAccessService,
  res: ConversationResponse,
  hash: string,
  sessionId: string,
  workspaceId: string,
  scoped?: ScopedSessionRead,
): Promise<HistoryProjectionFeatures> {
  if (Object.keys(historyProjectionAccess(svc)).length === 0) return {};
  try {
    return (await underHistoryScope(
      svc,
      res,
      hash,
      { sessionId, operation: "history-projection-features" },
      scoped,
      workspaceId,
    )) as HistoryProjectionFeatures;
  } catch (error) {
    if (error instanceof HttpError && error.code === REMOTE_ERROR_CODES.workspaceNotAuthorized)
      return {};
    throw error;
  }
}

export function matchHistoryProjection(
  svc: WebAccessService,
  { path, url, res, hash }: RouteContext,
) {
  if (path !== REMOTE_ROUTE.historyOutline && path !== REMOTE_ROUTE.historySummary) return;
  const outline = path === REMOTE_ROUTE.historyOutline;
  return async () => {
    const sessionId = svc.field(url.searchParams.get("sessionId"));
    const request = {
      operation: outline ? "history-outline" : "history-summary",
      sessionId,
      ...fields(url, outline),
    };
    const access = historyProjectionAccess(svc);
    const capability = outline ? contract.outline.capability : contract.summary.capability;
    if (!access[capability]) {
      svc.grant(hash);
      throw HttpError.fromContract(errors.historyProjectionUnavailable);
    }
    const result = await underHistoryScope(svc, res, hash, request);
    return svc.json(res, 200, result);
  };
}
