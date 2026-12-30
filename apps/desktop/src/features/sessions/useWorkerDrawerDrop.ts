import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent } from "react";
import {
  extractProjectAgentFailure,
  isWorkspaceResumeRefusal,
  projectAgentCopy,
  projectAgentReasonPhrase,
  projectAgentWorkerEligibilityReason,
} from "@agentkib/session-ui";
import type {
  ProjectAgentLeadEligibility,
  ProjectAgentState,
  ProjectAgentWorkerEligibility,
} from "@agentkib/web-client";
import { useOptionalAppDialogs } from "@/components/AppDialogProvider";
import {
  hasProjectAgentControl,
  requestProjectAgentControl,
} from "./conversation/features/sessions/project-agent-adapter";
import type { ConversationSessionSummary, WorkspaceSummary } from "@/core/types";
import { useI18n } from "@/core/useI18n";
import { displaySessionTitle } from "@/features/workspace/session-title";
import { createWorkspaceResumeConfirmation } from "./confirm-workspace-resume";
import { workerAssignmentCopy } from "./worker-assignment-copy";
import { workerDrawerCopy } from "./worker-drawer-copy";
import {
  assignedRemovalLead,
  drawerRemovalTarget,
  getDesktopWorkerRemoval,
  workerRemovalBlocked,
  type workerRemovalAliases,
} from "./worker-removal";
import {
  canLocallyAssignToDrawer,
  WORKER_ASSIGN_MIME,
  WORKER_REMOVE_MIME,
  type DrawerProviderAccess,
  type WorkerDrawerDragPayload,
  type WorkerDrawerModel,
} from "./worker-drawer-dnd";

type AssignmentOptionCandidate = {
  sessionId: string;
  reason: string | null;
  assigned?: boolean;
  eligibility?: ProjectAgentWorkerEligibility;
};

type AssignmentOptionsResult = {
  capable: boolean;
  remaining: number;
  reason?: string | null;
  eligibility?: ProjectAgentLeadEligibility;
  candidates: AssignmentOptionCandidate[];
};

type AssignmentCheck = {
  allowed: boolean;
  needsCandidateResume: boolean;
  needsLeadResume: boolean;
  refusal?: string;
};

type CachedAssignCheck = {
  dragId: number;
  leadId: string;
  candidateId: string;
  status: "pending" | "allowed" | "denied";
  promise: Promise<AssignmentCheck>;
};

const COLLAPSED_HOVER_EXPAND_MS = 350;

function candidateReasonOf(
  candidate: AssignmentOptionCandidate | undefined,
  requireLiveEligibility = false,
): string | null {
  if (!candidate || candidate.assigned) return null;
  const eligibilityReason = projectAgentWorkerEligibilityReason(candidate.eligibility);
  if (candidate.eligibility) return eligibilityReason ?? null;
  if (requireLiveEligibility && candidate.reason == null) return "session-unavailable";
  return candidate.reason ?? null;
}

function evaluateOptions(
  result: Partial<AssignmentOptionsResult> | null | undefined,
  candidateIds: readonly string[],
): AssignmentCheck {
  if (
    !result ||
    typeof result.capable !== "boolean" ||
    typeof result.remaining !== "number" ||
    !Array.isArray(result.candidates)
  ) {
    return { allowed: false, needsCandidateResume: false, needsLeadResume: false };
  }
  const leadReason =
    result.eligibility && !result.eligibility.availability.available
      ? result.eligibility.availability.reason
      : !result.capable
        ? (result.reason ?? "lead-not-controllable")
        : null;
  const needsLeadResume = isWorkspaceResumeRefusal(leadReason);
  const leadOk = (result.capable || needsLeadResume) && result.reason !== "delegation-paused";
  if (!leadOk || result.remaining <= 0) {
    return { allowed: false, needsCandidateResume: false, needsLeadResume: false };
  }
  const candidate = result.candidates.find((item) => candidateIds.includes(item.sessionId));
  if (!candidate || candidate.assigned) {
    return { allowed: false, needsCandidateResume: false, needsLeadResume: false };
  }
  const reason = candidateReasonOf(candidate, Boolean(result.eligibility));
  const needsCandidateResume = isWorkspaceResumeRefusal(reason);
  if (reason && !needsCandidateResume) {
    return { allowed: false, needsCandidateResume: false, needsLeadResume: false, refusal: reason };
  }
  return { allowed: true, needsCandidateResume, needsLeadResume };
}

export function useWorkerDrawerDrop({
  model,
  removalAliases,
  sessions,
  workspaces,
  access,
  targetGroupId,
  drawerOpen,
  setDrawerOpen,
  getWorkerDetail,
  onChanged,
  onStatusChanged,
}: {
  model: WorkerDrawerModel;
  removalAliases: ReturnType<typeof workerRemovalAliases>;
  sessions: readonly ConversationSessionSummary[];
  workspaces: readonly WorkspaceSummary[];
  access?: DrawerProviderAccess;
  targetGroupId?: string;
  drawerOpen: boolean;
  setDrawerOpen: (open: boolean) => void;
  getWorkerDetail?: (
    leadId: string,
    workerId: string,
  ) => ProjectAgentState["workers"][number] | undefined;
  onChanged: () => void | Promise<void>;
  onStatusChanged?: () => void;
}) {
  const { locale, tr } = useI18n();
  const dialogs = useOptionalAppDialogs();
  const copy = workerDrawerCopy[locale];
  const assignCopy = workerAssignmentCopy[locale];
  const management = projectAgentCopy(locale);

  const activeDragRef = useRef<WorkerDrawerDragPayload | null>(null);
  const [activeDrag, setActiveDrag] = useState<WorkerDrawerDragPayload | null>(null);
  const [drawerDropState, setDrawerDropState] = useState<"idle" | "valid" | "invalid">("idle");
  const [dropRefusal, setDropRefusal] = useState<string>();
  const [upperRemoveActive, setUpperRemoveActive] = useState(false);

  const assignmentLockRef = useRef(false);
  const [assignmentBusy, setAssignmentBusy] = useState(false);
  const dragSeqRef = useRef(0);
  const assignCheckRef = useRef<CachedAssignCheck | null>(null);
  const hoverExpandTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mountedRef = useRef(true);
  const workerRemoval = getDesktopWorkerRemoval();
  const removalModelRef = useRef({ model, removalAliases });
  useLayoutEffect(() => {
    removalModelRef.current = { model, removalAliases };
  }, [model, removalAliases]);
  const resolveRemoval = useCallback(
    (displayLeadId: string, worker: ConversationSessionSummary) => {
      const { model: current, removalAliases: aliases } = removalModelRef.current;
      if (
        current.kind === "hidden" ||
        current.kind === "disabled" ||
        current.readOnly ||
        current.providerDisabled ||
        current.ownerLead.id !== displayLeadId
      )
        return;
      const row = current.workers.find((item) => item.id === worker.id);
      const leadId = assignedRemovalLead(current.ownerLead, current.workers, aliases);
      if (!row || !leadId) return;
      const lead = workerRemoval.getLead(leadId);
      const target = drawerRemovalTarget(lead, leadId, row, aliases);
      return target && { lead, leadId, ...target };
    },
    [workerRemoval],
  );
  const modelKindRef = useRef(model.kind);
  const drawerOpenRef = useRef(drawerOpen);
  const ownerLeadId =
    model.kind === "hidden" || model.kind === "disabled" ? undefined : model.ownerLead.id;
  const ownerLeadIdRef = useRef(ownerLeadId);
  const liveWorkerIds =
    model.kind === "hidden" || model.kind === "disabled"
      ? []
      : model.workers.map((worker) => worker.id);
  const liveWorkerIdsKey = liveWorkerIds.join("\n");
  const liveWorkerIdsRef = useRef<Set<string>>(new Set(liveWorkerIds));
  const dropScopeKey = ownerLeadId ?? model.kind;
  const [trackedScopeKey, setTrackedScopeKey] = useState(dropScopeKey);
  const removeSourceStillLive =
    activeDrag?.kind === "remove"
      ? drawerOpen &&
        model.kind !== "hidden" &&
        model.kind !== "disabled" &&
        activeDrag.leadId === ownerLeadId &&
        liveWorkerIds.includes(activeDrag.worker.id)
      : true;
  if (trackedScopeKey !== dropScopeKey) {
    setTrackedScopeKey(dropScopeKey);
    if (drawerDropState !== "idle") setDrawerDropState("idle");
    if (dropRefusal !== undefined) setDropRefusal(undefined);
    if (activeDrag?.kind === "remove" && !removeSourceStillLive) {
      setActiveDrag(null);
      setUpperRemoveActive(false);
    }
  } else {
    if (activeDrag?.kind === "remove" && !removeSourceStillLive) {
      setActiveDrag(null);
      if (upperRemoveActive) setUpperRemoveActive(false);
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(hoverExpandTimerRef.current);
    };
  }, []);

  const clearHoverExpand = useCallback(() => {
    clearTimeout(hoverExpandTimerRef.current);
    hoverExpandTimerRef.current = undefined;
  }, []);

  const finishWorkerDrag = useCallback(() => {
    clearHoverExpand();
    activeDragRef.current = null;
    assignCheckRef.current = null;
    setDropRefusal(undefined);
    setActiveDrag(null);
    setDrawerDropState("idle");
    setUpperRemoveActive(false);
  }, [clearHoverExpand]);

  // Cancel stale hover-expand timers and cached assignment checks when the drawer hides, disables,
  // or switches to another team so exiting drawers never trigger side effects.
  useEffect(() => {
    clearHoverExpand();
    if (model.kind === "hidden" || model.kind === "disabled") {
      assignCheckRef.current = null;
      return;
    }
    if (assignCheckRef.current && assignCheckRef.current.leadId !== ownerLeadId) {
      assignCheckRef.current = null;
    }
  }, [clearHoverExpand, model.kind, ownerLeadId]);

  // Synchronize live drawer refs and cancel any in-flight remove drag immediately when the drawer
  // collapses, hides, disables, switches teams, or loses the dragged worker row so exiting or
  // unmounted rows never strand remove-drag indicators or stale drop refs.
  useLayoutEffect(() => {
    modelKindRef.current = model.kind;
    drawerOpenRef.current = drawerOpen;
    ownerLeadIdRef.current = ownerLeadId;
    const workerIdSet = new Set(liveWorkerIdsKey ? liveWorkerIdsKey.split("\n") : []);
    liveWorkerIdsRef.current = workerIdSet;
    const drag = activeDragRef.current;
    if (
      drag?.kind === "remove" &&
      (model.kind === "hidden" ||
        model.kind === "disabled" ||
        !drawerOpen ||
        drag.leadId !== ownerLeadId ||
        !workerIdSet.has(drag.worker.id))
    ) {
      activeDragRef.current = null;
    }
  }, [drawerOpen, liveWorkerIdsKey, model.kind, ownerLeadId]);

  // Listen for dragend at window capture level so drag cleanup remains decoupled from whether
  // the source row became inert or unmounted during a drawer collapse or list update.
  useEffect(() => {
    if (!activeDrag) return;
    const handleWindowDragEnd = () => {
      finishWorkerDrag();
    };
    window.addEventListener("dragend", handleWindowDragEnd, true);
    return () => {
      window.removeEventListener("dragend", handleWindowDragEnd, true);
    };
  }, [activeDrag, finishWorkerDrag]);

  const prefetchAssignOptions = useCallback(
    (leadId: string, candidate: ConversationSessionSummary, dragId: number) => {
      const candidateIds = [candidate.id, ...(candidate.indexedSessionIds ?? [])];
      if (!hasProjectAgentControl()) {
        const denied = Promise.resolve({
          allowed: false,
          needsCandidateResume: false,
          needsLeadResume: false,
        });
        assignCheckRef.current = {
          dragId,
          leadId,
          candidateId: candidate.id,
          status: "denied",
          promise: denied,
        };
        return;
      }
      const promise: Promise<AssignmentCheck> = requestProjectAgentControl({
        operation: "lead-assignment-options",
        sessionId: leadId,
        candidateIds,
      }).then(
        (value) => evaluateOptions(value as Partial<AssignmentOptionsResult> | null, candidateIds),
        () => ({ allowed: false, needsCandidateResume: false, needsLeadResume: false }),
      );
      const entry: CachedAssignCheck = {
        dragId,
        leadId,
        candidateId: candidate.id,
        status: "pending",
        promise,
      };
      assignCheckRef.current = entry;
      void promise.then((outcome) => {
        if (assignCheckRef.current !== entry) return;
        entry.status = outcome.allowed ? "allowed" : "denied";
        if (!outcome.allowed && mountedRef.current) {
          // A rejected drag may never fire drop. Show the host's reason while hovering.
          setDropRefusal(outcome.refusal);
          clearHoverExpand();
          setDrawerDropState((current) => (current === "valid" ? "invalid" : current));
        }
      });
    },
    [clearHoverExpand],
  );

  const startAssignDrag = useCallback(
    (event: DragEvent, session: ConversationSessionSummary, groupId: string) => {
      const dragId = ++dragSeqRef.current;
      const payload: WorkerDrawerDragPayload = { kind: "assign", session, groupId };
      activeDragRef.current = payload;
      setDropRefusal(undefined);
      setActiveDrag(payload);
      try {
        event.dataTransfer.setData(
          WORKER_ASSIGN_MIME,
          JSON.stringify({ sessionId: session.id, groupId }),
        );
      } catch {
        // Synthetic tests may supply a partial dataTransfer object.
      }
      if (
        !assignmentLockRef.current &&
        canLocallyAssignToDrawer({
          dragged: session,
          draggedGroupId: groupId,
          model,
          sessions,
          workspaces,
          access,
          targetGroupId,
        }) &&
        model.kind !== "hidden" &&
        model.kind !== "disabled"
      ) {
        prefetchAssignOptions(model.ownerLead.id, session, dragId);
      } else {
        assignCheckRef.current = null;
      }
    },
    [access, model, prefetchAssignOptions, sessions, targetGroupId, workspaces],
  );

  const startRemoveDrag = useCallback(
    (event: DragEvent, leadId: string, worker: ConversationSessionSummary) => {
      const target = resolveRemoval(leadId, worker);
      if (!target || workerRemovalBlocked(target.lead, target.workerId, target.revision)) {
        event.preventDefault();
        return;
      }
      const payload: WorkerDrawerDragPayload = { kind: "remove", leadId, worker };
      activeDragRef.current = payload;
      setActiveDrag(payload);
      event.dataTransfer.effectAllowed = "move";
      try {
        event.dataTransfer.setData(
          WORKER_REMOVE_MIME,
          JSON.stringify({ leadId, workerId: worker.id }),
        );
      } catch {
        // Synthetic tests may supply a partial dataTransfer object.
      }
    },
    [resolveRemoval],
  );

  const canAcceptCurrentAssign = useCallback((): boolean => {
    if (assignmentLockRef.current) return false;
    const drag = activeDragRef.current;
    if (!drag || drag.kind !== "assign") return false;
    if (model.kind === "hidden" || model.kind === "disabled") return false;
    const locallyOk = canLocallyAssignToDrawer({
      dragged: drag.session,
      draggedGroupId: drag.groupId,
      model,
      sessions,
      workspaces,
      access,
      targetGroupId,
    });
    if (!locallyOk) return false;
    const cached = assignCheckRef.current;
    if (
      cached &&
      cached.leadId === model.ownerLead.id &&
      cached.candidateId === drag.session.id &&
      cached.status === "denied"
    ) {
      return false;
    }
    return true;
  }, [access, model, sessions, targetGroupId, workspaces]);

  const handleDrawerDragOver = useCallback(
    (event: DragEvent) => {
      if (model.kind === "hidden" || model.kind === "disabled") {
        clearHoverExpand();
        setDrawerDropState("idle");
        return;
      }
      const drag = activeDragRef.current;
      if (!drag) return;
      if (drag.kind === "remove") {
        // Dropping a worker back inside the drawer cancels silently.
        clearHoverExpand();
        event.dataTransfer.dropEffect = "none";
        setDrawerDropState("idle");
        return;
      }
      event.preventDefault();
      if (!canAcceptCurrentAssign()) {
        clearHoverExpand();
        event.dataTransfer.dropEffect = "none";
        setDrawerDropState("invalid");
        return;
      }
      event.dataTransfer.dropEffect = "move";
      setDrawerDropState("valid");
      if (!drawerOpen && hoverExpandTimerRef.current === undefined) {
        hoverExpandTimerRef.current = setTimeout(() => {
          hoverExpandTimerRef.current = undefined;
          if (
            mountedRef.current &&
            activeDragRef.current?.kind === "assign" &&
            modelKindRef.current !== "hidden" &&
            modelKindRef.current !== "disabled"
          ) {
            setDrawerOpen(true);
          }
        }, COLLAPSED_HOVER_EXPAND_MS);
      }
    },
    [canAcceptCurrentAssign, clearHoverExpand, drawerOpen, model.kind, setDrawerOpen],
  );

  const handleDrawerDragLeave = useCallback(
    (event: DragEvent) => {
      const nextTarget = event.relatedTarget as Node | null;
      if (nextTarget && event.currentTarget.contains(nextTarget)) return;
      clearHoverExpand();
      setDrawerDropState("idle");
    },
    [clearHoverExpand],
  );

  const handleDrawerDrop = useCallback(
    async (event: DragEvent) => {
      const drag = activeDragRef.current;
      const cachedCheck = assignCheckRef.current;
      clearHoverExpand();
      setDrawerDropState("idle");
      if (!drag || drag.kind !== "assign") return;
      event.preventDefault();
      event.stopPropagation();

      if (!canAcceptCurrentAssign() || model.kind === "hidden" || model.kind === "disabled") {
        finishWorkerDrag();
        return;
      }

      if (!hasProjectAgentControl()) {
        finishWorkerDrag();
        return;
      }

      const targetLead = model.ownerLead;
      const draggedSession = drag.session;
      const wasLead = targetLead.orchestration?.role === "lead";
      finishWorkerDrag();

      // Acquire single-flight lock synchronously (D-1).
      if (assignmentLockRef.current) return;
      assignmentLockRef.current = true;
      setAssignmentBusy(true);
      const stillCurrent = () => mountedRef.current;
      try {
        const candidateIds = [draggedSession.id, ...(draggedSession.indexedSessionIds ?? [])];
        const check: AssignmentCheck =
          cachedCheck &&
          cachedCheck.leadId === targetLead.id &&
          cachedCheck.candidateId === draggedSession.id
            ? await cachedCheck.promise
            : await requestProjectAgentControl({
                operation: "lead-assignment-options",
                sessionId: targetLead.id,
                candidateIds,
              }).then(
                (value) =>
                  evaluateOptions(value as Partial<AssignmentOptionsResult> | null, candidateIds),
                () => ({ allowed: false, needsCandidateResume: false, needsLeadResume: false }),
              );
        if (!stillCurrent()) return;
        if (!check.allowed) {
          if (check.refusal)
            void dialogs?.notify({ description: projectAgentReasonPhrase(locale, check.refusal) });
          return;
        }

        // D-5: first assignment into non-lead session must show existing first-assignment confirm.
        if (!wasLead) {
          if (!dialogs) return;
          const accepted = await dialogs.confirm({
            title: copy.firstAssignTitle,
            description: assignCopy.firstAssignment,
            confirmLabel: management.confirm,
            cancelLabel: tr("common.cancel"),
          });
          if (!accepted || !stillCurrent()) return;
        }

        // D-5: Codex workspace resume confirmation when needed.
        let workspaceResumeTickets: Record<string, string> | undefined;
        const resumeSessions: { id: string; title: string }[] = [];
        if (check.needsLeadResume) {
          resumeSessions.push({
            id: targetLead.id,
            title: displaySessionTitle(targetLead.title, tr),
          });
        }
        if (check.needsCandidateResume) {
          resumeSessions.push({
            id: draggedSession.id,
            title: displaySessionTitle(draggedSession.title, tr),
          });
        }
        if (resumeSessions.length > 0) {
          if (!dialogs) return;
          workspaceResumeTickets = await createWorkspaceResumeConfirmation(dialogs.confirm)(
            {
              operation: "lead-assign-workers",
              sessionId: targetLead.id,
              workers: [draggedSession.id],
            },
            resumeSessions,
            locale,
            stillCurrent,
          );
          if (!workspaceResumeTickets || !stillCurrent()) return;
        }

        // D-2: non-optimistic assign; wait for host receipt then refresh directory.
        await requestProjectAgentControl({
          operation: "lead-assign-workers",
          sessionId: targetLead.id,
          workers: [draggedSession.id],
          ...(workspaceResumeTickets ? { workspaceResumeTickets } : {}),
        });
        await onChanged();
        onStatusChanged?.();
      } catch (error) {
        if (dialogs && mountedRef.current) {
          const parsed = extractProjectAgentFailure(error, locale);
          void dialogs.notify({ description: parsed.phrase });
        }
      } finally {
        assignmentLockRef.current = false;
        if (mountedRef.current) setAssignmentBusy(false);
      }
    },
    [
      assignCopy.firstAssignment,
      canAcceptCurrentAssign,
      clearHoverExpand,
      copy.firstAssignTitle,
      dialogs,
      finishWorkerDrag,
      locale,
      management.confirm,
      model,
      onChanged,
      onStatusChanged,
      tr,
    ],
  );

  const requestRemoveWorker = useCallback(
    async (
      leadId: string,
      worker: ConversationSessionSummary,
      detail?: ProjectAgentState["workers"][number],
    ): Promise<void> => {
      if (!dialogs || !hasProjectAgentControl()) return;
      const target = resolveRemoval(leadId, worker);
      if (!target) {
        onStatusChanged?.();
        return;
      }
      try {
        const title = displaySessionTitle(worker.title, tr);
        const liveDetail =
          getWorkerDetail?.(leadId, target.workerId) ??
          (detail?.sessionId === target.workerId ? detail : undefined);
        const liveStatus = liveDetail?.status;
        const catalogStatus = worker.continuation?.status;
        const isActiveStatus = (value: string | undefined) =>
          value === "running" ||
          value === "starting" ||
          value === "awaiting-approval" ||
          value === "waiting-input";
        const hasRunningTurn =
          liveDetail?.stopEnabled === true ||
          isActiveStatus(liveStatus) ||
          isActiveStatus(catalogStatus) ||
          worker.externalTurn?.status === "running";
        const baseDescription = management.removeConfirm(title);
        const description = `${baseDescription} ${
          hasRunningTurn ? copy.removeRunningNote : copy.removePendingNote
        }`;
        await workerRemoval.run({
          leadId: target.leadId,
          workerId: target.workerId,
          candidateRevision: target.revision,
          confirm: () =>
            dialogs.confirm({
              title: management.removeWorker,
              description,
              tone: "destructive",
              confirmLabel: management.removeWorker,
              cancelLabel: management.cancel,
            }),
          canSubmit: () => {
            if (!mountedRef.current) return false;
            const current = resolveRemoval(leadId, worker);
            const valid =
              current?.leadId === target.leadId &&
              current.workerId === target.workerId &&
              current.revision >= (current.lead.invalidatedAt.get(target.workerId) ?? 0);
            if (!valid) onStatusChanged?.();
            return valid;
          },
          submit: async () => {
            // This operation releases the assignment ledger entry. The session and its runner stay.
            await requestProjectAgentControl({
              operation: "lead-worker-remove",
              sessionId: target.leadId,
              worker: target.workerId,
            });
            await onChanged();
          },
        });
      } catch (error) {
        if (mountedRef.current) {
          const parsed = extractProjectAgentFailure(error, locale);
          void dialogs.notify({ description: parsed.phrase });
        }
      }
    },
    [
      copy.removePendingNote,
      copy.removeRunningNote,
      dialogs,
      getWorkerDetail,
      locale,
      management,
      onChanged,
      onStatusChanged,
      tr,
      resolveRemoval,
      workerRemoval,
    ],
  );

  const isRemoveDragStillLive = useCallback((drag: WorkerDrawerDragPayload | null) => {
    if (!drag || drag.kind !== "remove") return false;
    return (
      drawerOpenRef.current &&
      modelKindRef.current !== "hidden" &&
      modelKindRef.current !== "disabled" &&
      ownerLeadIdRef.current === drag.leadId &&
      liveWorkerIdsRef.current.has(drag.worker.id)
    );
  }, []);

  const handleUpperDragOver = useCallback(
    (event: DragEvent) => {
      const drag = activeDragRef.current;
      if (!drag || drag.kind !== "remove") return;
      if (!isRemoveDragStillLive(drag)) {
        finishWorkerDrag();
        return;
      }
      const target = resolveRemoval(drag.leadId, drag.worker);
      if (!target || workerRemovalBlocked(target.lead, target.workerId, target.revision)) {
        event.dataTransfer.dropEffect = "none";
        setUpperRemoveActive(false);
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      setUpperRemoveActive(true);
    },
    [finishWorkerDrag, isRemoveDragStillLive, resolveRemoval],
  );

  const handleUpperDragLeave = useCallback((event: DragEvent) => {
    const nextTarget = event.relatedTarget as Node | null;
    if (nextTarget && event.currentTarget.contains(nextTarget)) return;
    setUpperRemoveActive(false);
  }, []);

  const handleUpperDrop = useCallback(
    (event: DragEvent) => {
      const drag = activeDragRef.current;
      if (!drag || drag.kind !== "remove") return;
      if (!isRemoveDragStillLive(drag)) {
        finishWorkerDrag();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      finishWorkerDrag();
      void requestRemoveWorker(drag.leadId, drag.worker);
    },
    [finishWorkerDrag, isRemoveDragStillLive, requestRemoveWorker],
  );

  return {
    activeDrag,
    drawerDropState,
    dropRefusal:
      drawerDropState === "invalid" && dropRefusal
        ? projectAgentReasonPhrase(locale, dropRefusal)
        : undefined,
    upperRemoveActive,
    assignmentBusy,
    startAssignDrag,
    startRemoveDrag,
    finishWorkerDrag,
    handleDrawerDragOver,
    handleDrawerDragLeave,
    handleDrawerDrop,
    handleUpperDragOver,
    handleUpperDragLeave,
    handleUpperDrop,
    requestRemoveWorker,
  };
}
