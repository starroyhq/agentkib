import {
  catalogSourceRetry,
  isCatalogSourceReason,
  type IncompleteSessionSource,
} from "@agentkib/runtime-protocol";
import { ANTIGRAVITY_ACP_DISABLED } from "./agents/antigravity/acp-enabled";

export { ANTIGRAVITY_ACP_DISABLED };

export const sessionSourceReasonPattern = /^[a-z][a-z0-9-]{0,79}$/;

export function canRetrySessionSource(reason: string): boolean {
  const retry = catalogSourceRetry(reason);
  return retry === "after-backoff" || retry === "after-refresh";
}

function isScanProgress(reason: string): boolean {
  return reason === "not-scanned" || reason === "refreshing" || reason === "classification-pending";
}

/** Both scan progress and retryable failures leave missing rows unverified. */
export function projectIncompleteSessionSources(
  sources: ReadonlyArray<{
    workspaceId: string;
    agent: string;
    reasons?: readonly string[];
    deferredWithCoverage?: true;
  }>,
): IncompleteSessionSource[] {
  return sources.flatMap(({ workspaceId, agent, reasons, deferredWithCoverage }) => {
    if (!reasons?.some((reason) => isScanProgress(reason) || canRetrySessionSource(reason)))
      return [];
    const progressOnly =
      reasons.every(isScanProgress) &&
      (deferredWithCoverage ||
        reasons.some((reason) => reason === "refreshing" || reason === "classification-pending"));
    return [{ workspaceId, agent, ...(progressOnly && { progressOnly: true }) }];
  });
}

export function parseSessionSourceReasons(detail: string | null): string[] {
  if (!detail?.startsWith("[") || detail.length > 2048) return [];
  try {
    const parsed: unknown = JSON.parse(detail);
    return Array.isArray(parsed)
      ? parsed.filter(
          (reason): reason is string =>
            typeof reason === "string" &&
            (reason === ANTIGRAVITY_ACP_DISABLED || isCatalogSourceReason(reason)),
        )
      : [];
  } catch {
    return [];
  }
}
