import { deduplicateRoleLabel } from "@agentkib/session-ui";
import type { ProjectAgentState } from "@agentkib/web-client";
import type { ConversationSessionSummary } from "@/core/types";
import { displaySessionTitle } from "@/features/workspace/session-title";
import type { WorkerDrawerCopy } from "./worker-drawer-copy";

export type WorkerStatusDetail = ProjectAgentState["workers"][number];

/**
 * Sidebar drawer inline role display policy (sidebar-cleanup spec §3):
 * - "disambiguate" (Scheme A, default): show frameless muted `· {role}` only when the
 *   worker is untitled, missing from catalog (`fromCatalog === false`), or collides in
 *   display title with a same-team peer of a different post-dedupe role.
 * - "always" (Scheme B): show frameless muted trailing role whenever not contained in title.
 * Flip this single constant if product switches from Scheme A to Scheme B.
 */
export type SidebarWorkerRoleDisplayMode = "disambiguate" | "always";
export const SIDEBAR_WORKER_ROLE_DISPLAY_MODE: SidebarWorkerRoleDisplayMode = "disambiguate";

export type ResolvedSidebarWorkerInlineRole =
  | { placement: "inline"; label: string }
  | { placement: "trailing"; label: string };

const DEFAULT_UNTITLED_TITLES = new Set([
  "未命名会话",
  "未命名對話",
  "無題の会話",
  "untitled session",
]);

function normalizeRoleKey(value: string | null | undefined): string {
  return value?.trim().toLowerCase() ?? "";
}

function isDefaultUntitledTitle(
  rawTitle: string | null | undefined,
  displayTitle: string,
  untitled: string,
): boolean {
  if (!rawTitle?.trim()) return true;
  const key = normalizeRoleKey(displayTitle);
  if (!key) return true;
  return key === normalizeRoleKey(untitled) || DEFAULT_UNTITLED_TITLES.has(key);
}

/** Fingerprint of catalog-visible lead/worker states used to verify cached `lead-status` freshness. */
export function workerTeamSignalKey(
  lead: Pick<ConversationSessionSummary, "id" | "continuation" | "updated_at">,
  workers: readonly ConversationSessionSummary[],
): string {
  return [
    lead.id,
    lead.continuation?.status ?? "",
    lead.updated_at ?? "",
    ...workers.map((worker) =>
      [
        worker.id,
        worker.continuation?.status ?? "",
        worker.externalTurn?.status ?? "",
        worker.readState?.status ?? "",
        worker.readState?.version ?? "",
        worker.updated_at ?? "",
      ].join(":"),
    ),
  ].join("\n");
}

function isWaitingStatus(status: string | undefined): boolean {
  return status === "awaiting-approval" || status === "waiting-input";
}

function isRunningStatus(status: string | undefined): boolean {
  return status === "running" || status === "starting";
}

export function resolveWorkerDisplayStatus(
  session: ConversationSessionSummary,
  detail?: WorkerStatusDetail,
): "running" | "waiting" | "unavailable" | "idle" {
  const catalogStatus = session.continuation?.status;
  const detailStatus = detail?.status;
  if (isWaitingStatus(catalogStatus) || isWaitingStatus(detailStatus)) return "waiting";
  if (
    catalogStatus === "unavailable" ||
    detailStatus === "unavailable" ||
    (detail?.eligibility !== undefined && !detail.eligibility.availability.available)
  ) {
    return "unavailable";
  }
  const effectiveStatus = detailStatus ?? catalogStatus;
  if (isRunningStatus(effectiveStatus) || session.externalTurn?.status === "running") {
    return "running";
  }
  return "idle";
}

export interface WorkerTeamActivityCounts {
  running: number;
  waiting: number;
  unavailable: number;
}

export function countWorkerTeamActivity(
  workers: readonly ConversationSessionSummary[],
  details?: ReadonlyMap<string, WorkerStatusDetail>,
): WorkerTeamActivityCounts {
  let running = 0;
  let waiting = 0;
  let unavailable = 0;
  for (const worker of workers) {
    const kind = resolveWorkerDisplayStatus(worker, details?.get(worker.id));
    if (kind === "waiting") waiting += 1;
    else if (kind === "unavailable") unavailable += 1;
    else if (kind === "running") running += 1;
  }
  return { running, waiting: waiting + unavailable, unavailable };
}

export function formatWorkerTeamActivitySummary(
  counts: WorkerTeamActivityCounts | undefined,
  copy: WorkerDrawerCopy,
): string {
  if (!counts || (counts.running === 0 && counts.waiting === 0)) return "";
  if (counts.waiting > 0 && counts.running > 0) {
    return copy.summaryBoth(counts.waiting, counts.running);
  }
  if (counts.waiting > 0) return copy.summaryWaiting(counts.waiting);
  return copy.summaryRunning(counts.running);
}

export function resolveSidebarWorkerInlineRole({
  worker,
  title,
  fromCatalog = true,
  roleLabel,
  teamWorkers,
  workerDetails,
  tr,
  mode = SIDEBAR_WORKER_ROLE_DISPLAY_MODE,
}: {
  worker: ConversationSessionSummary;
  title: string;
  /** False when the session is missing from the catalog and displays a synthetic lane label. */
  fromCatalog?: boolean;
  roleLabel: string | null | undefined;
  teamWorkers: readonly ConversationSessionSummary[];
  workerDetails?: ReadonlyMap<string, WorkerStatusDetail>;
  tr: (key: string) => string;
  mode?: SidebarWorkerRoleDisplayMode;
}): ResolvedSidebarWorkerInlineRole | undefined {
  const deduped = deduplicateRoleLabel(title, roleLabel);
  if (!deduped) return undefined;
  if (mode === "always") return { placement: "trailing", label: deduped };

  // Scheme A: show muted `· {role}` when catalog missed or title is default untitled.
  if (!fromCatalog || isDefaultUntitledTitle(worker.title, title, tr("conversations.untitled"))) {
    return { placement: "inline", label: deduped };
  }

  // Scheme A: show muted `· {role}` when >= 2 same-team peers share title with differing roles.
  const targetTitleKey = normalizeRoleKey(title);
  const targetRoleKey = normalizeRoleKey(deduped);

  const hasDistinctRoleSibling = teamWorkers.some((peer) => {
    if (peer.id === worker.id) return false;
    const peerTitle = displaySessionTitle(peer.title, tr);
    if (normalizeRoleKey(peerTitle) !== targetTitleKey) return false;
    const peerRole = deduplicateRoleLabel(peerTitle, workerDetails?.get(peer.id)?.role?.label);
    return normalizeRoleKey(peerRole) !== targetRoleKey;
  });

  return hasDistinctRoleSibling ? { placement: "inline", label: deduped } : undefined;
}
