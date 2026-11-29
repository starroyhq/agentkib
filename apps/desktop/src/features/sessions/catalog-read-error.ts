import type { tr as Translate } from "@/core/i18n";
import type { SupportedLocale } from "@/core/types";
import {
  isBusyRead,
  lookupRegisteredReasonPhrase,
  presentReasonCode,
  type ReasonCodeActionKind,
} from "@agentkib/session-ui";
import { ApiError } from "@agentkib/web-client";

export interface CatalogReadErrorPresentation {
  phrase: string;
  action: ReasonCodeActionKind;
}

type CatalogReadErrorDescription =
  | { key: string; action: ReasonCodeActionKind }
  | { reason: string | undefined };

export function isCatalogReadTimeout(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 504 &&
    (error.code === "catalog_read_timeout" || error.code === "outcome_unknown")
  );
}

function extractCatalogReadCode(error: unknown): string | undefined {
  if (error instanceof ApiError) {
    if (error.unregisteredReason) return undefined;
    return error.reason ?? error.code;
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  // IPC can prepend an Error or RuntimeRequestError wrapper to a standalone error code.
  return message.trim().match(/(?:^|:\s*)([a-z][a-z0-9_.-]*)$/i)?.[1];
}

function describeCatalogReadError(error: unknown): CatalogReadErrorDescription {
  if (isCatalogReadTimeout(error)) {
    return { key: "sessions.catalogReadTimeout", action: "retry" };
  }
  if (isBusyRead(error)) {
    return { key: "sessions.catalogReadBusy", action: "retry" };
  }
  const code = extractCatalogReadCode(error);
  switch (code) {
    case "catalog_read_timeout":
      return { key: "sessions.catalogReadTimeout", action: "retry" };
    case "outcome_unknown":
      if (!(error instanceof ApiError))
        return { key: "sessions.catalogReadTimeout", action: "retry" };
      break;
    case "operation_busy":
    case "rate_limited":
      return { key: "sessions.catalogReadBusy", action: "retry" };
    case "session-index-stale":
    case "session-catalog-stale":
    case "catalog-resync-required":
    case "catalog_stale":
    case "stale_boot":
    case "access_changed":
      return { key: "sessions.catalogReadChanged", action: "refresh" };
    case "account_login_required":
    case "access_ended":
      return { key: "sessions.catalogReadSignIn", action: "none" };
    case "permission_denied":
      return { key: "sessions.catalogReadDenied", action: "none" };
    case "response_too_large":
      return { key: "sessions.catalogReadTooLarge", action: "none" };
  }
  if (error instanceof ApiError) {
    if (error.status === 413) return { key: "sessions.catalogReadTooLarge", action: "none" };
    if (error.status === 429) return { key: "sessions.catalogReadBusy", action: "retry" };
    if (error.status === 401) return { key: "sessions.catalogReadSignIn", action: "none" };
    if (error.status === 403) return { key: "sessions.catalogReadDenied", action: "none" };
    if (error.unregisteredReason) return { reason: undefined };
  }
  if (code && lookupRegisteredReasonPhrase(code, "en-US")) return { reason: code };
  return { key: "sessions.catalogReadUnavailable", action: "retry" };
}

/** Schedule recovery only for failures with an existing direct read retry. */
export function canRetryCatalogRead(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") return false;
  const description = describeCatalogReadError(error);
  return (
    ("key" in description
      ? description.action
      : presentReasonCode(description.reason, "en-US").action) === "retry"
  );
}

/** Localize a read failure and its permitted action without exposing wire codes or diagnostics. */
export function catalogReadErrorPresentation(
  error: unknown,
  locale: SupportedLocale,
  tr: typeof Translate,
): CatalogReadErrorPresentation {
  const description = describeCatalogReadError(error);
  if ("key" in description) return { phrase: tr(description.key), action: description.action };
  const { phrase, action } = presentReasonCode(description.reason, locale);
  return { phrase, action };
}

/** Localize a read failure without putting wire codes or diagnostic details in the directory. */
export function catalogReadError(error: unknown, tr: typeof Translate): string {
  return catalogReadErrorPresentation(error, "en-US", tr).phrase;
}
