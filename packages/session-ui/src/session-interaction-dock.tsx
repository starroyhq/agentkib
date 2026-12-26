import { useCallback } from "react";
import type {
  Access,
  Approval,
  ConversationEvent,
  Decision,
  Live,
  SessionCapabilities,
  UserQuestionRequest,
} from "@agentkib/web-client";
import { sessionApprovalRuntime } from "./agents/session-approvals";
import {
  shallowCapabilitiesPending,
  isShallowSupportCapabilities,
} from "./agents/antigravity/shallow-support";
import { claudeConnectionReason } from "./agents/claude-code/connection-copy";
import { ClaudeTerminalHandover } from "./agents/claude-code/terminal-handover";
import { resolveSessionProvider, sessionProviderControlsDisabled } from "./session-provider";
import type { SessionSurface } from "./session-surface-copy";
import { InteractionDock, type InteractionNotice } from "./interaction-card";
import { interactionKey, sessionInteractionItems } from "./interaction-items";
import { fillCopy, interactionCardCopy, type InteractionLocale } from "./interaction-model";
import type {
  InteractionIdentity,
  InteractionOperation,
  InteractionOutcome,
} from "./interaction-outcomes";
import type { SessionOutcomeControls } from "./conversation/sessions/session-outcome-action";
import { managedErrorCopyForSurface } from "./conversation/sessions/managed-error-copy";

interface SessionInteractionState extends SessionOutcomeControls {
  current?: Parameters<typeof resolveSessionProvider>[0];
  capabilities?: SessionCapabilities;
  live?: Live | null;
  access?: Access | null;
  online: boolean;
  controlReady: boolean;
  busy: boolean;
  notice?: string;
  noticeReason?: string;
  noticeSource?: string;
  locale: InteractionLocale;
  selected: string;
  currentWorkspace?: { path?: string };
  modal?: unknown;
  setModal: (modal: undefined) => void;
  interactionOutcome?: (
    kind: InteractionOperation,
    item: InteractionIdentity,
  ) => InteractionOutcome | undefined;
  canStop: boolean;
  capabilitiesLoading?: boolean;
  runSessionAction?: (
    action: "adopt-terminal" | "handover-terminal",
    fields?: { handoffConfirmed?: true; turnId?: string },
  ) => unknown;
  control: (
    kind: "approve" | "answer",
    approval?: Approval,
    decision?: Decision,
    question?: UserQuestionRequest,
    answers?: Record<string, string[]>,
    extra?: { nativeDecision?: unknown; answerNotes?: Record<string, string> },
  ) => unknown;
}

function isInteraction(value: unknown): value is Approval | UserQuestionRequest {
  return (
    !!value &&
    typeof value === "object" &&
    "requestId" in value &&
    "turnId" in value &&
    !("kind" in value)
  );
}

/**
 * The open session's approvals and questions as cards above the composer. Every agent uses the
 * same card; this only decides what this device may do with each request and sends the decision.
 */
export function SessionInteractionDock({
  session,
  agent,
  history,
  surface = "desktop",
}: {
  session: SessionInteractionState;
  agent: string;
  explainReason?: (reason: string) => string;
  history?: readonly ConversationEvent[];
  surface?: SessionSurface;
}) {
  const {
    live,
    access,
    online,
    controlReady,
    busy,
    notice,
    noticeSource,
    locale,
    control,
    modal,
    setModal,
    selected,
    currentWorkspace,
    canStop,
    runSessionAction,
  } = session;
  const focused = useCallback(() => setModal(undefined), [setModal]);
  if (!live || live.sessionId !== selected || !access) return null;
  const t = interactionCardCopy(locale, surface);
  const providerDisabled = sessionProviderControlsDisabled(
    access,
    session.current?.id === selected ? session.current.agent : undefined,
    live.reason,
  );
  const selectedCapabilities =
    session.capabilities?.sessionId === selected ? session.capabilities : undefined;
  const shallowUiBlocked =
    isShallowSupportCapabilities(selectedCapabilities) ||
    shallowCapabilitiesPending(
      session.current?.id === selected ? session.current.agent : undefined,
      selectedCapabilities,
      session.capabilitiesLoading,
    );
  const fromCard = noticeSource === "approve" || noticeSource === "answer";
  const connection = resolveSessionProvider(session.current, session.capabilities)?.connection
    ?.kind;
  const native = sessionApprovalRuntime(live, connection);
  const external =
    live.executionLocation === "external" ||
    (live.executionLocation === undefined &&
      live.execution?.owner === "external" &&
      live.execution.observed &&
      live.execution.confidence === "live");
  const vanished: InteractionNotice | undefined =
    !busy && native?.reportsWithdrawn && external
      ? {
          tone: "done",
          text: agent ? fillCopy(t.answeredElsewhere, { agent }) : t.handledElsewhere,
        }
      : undefined;
  const { items, approvals, questions } = sessionInteractionItems(live, access, {
    locale,
    surface,
    sessionId: selected,
    agent,
    workspacePath: currentWorkspace?.path,
    connection,
    canStop: canStop && !providerDisabled && !shallowUiBlocked,
    ready: online && controlReady && !providerDisabled && !shallowUiBlocked,
    blocked: session.blocksOutcome,
    uncertain: false,
  });
  const cards = items.map((item) => {
    const kind = item.kind === "approval" ? "approve" : "answer";
    const identity = item.kind === "approval" ? approvals.get(item.key) : questions.get(item.key);
    const outcome = identity && session.interactionOutcome?.(kind, identity);
    if (!outcome) return item;
    const notice: InteractionNotice | undefined =
      outcome === "checking"
        ? { tone: "pending", text: t.uncertain }
        : outcome === "accepted"
          ? { tone: "done", text: t.handled }
          : { tone: "neutral", text: managedErrorCopyForSurface(locale, surface).unconfirmed };
    return { ...item, enabled: false, outcome, notice };
  });
  const handoverFeatures =
    session.capabilities?.sessionId === selected ? session.capabilities.features : undefined;
  const handoverReason = live.terminalHandover?.reason;
  const terminalAction = runSessionAction && live.terminalHandover && (
    <ClaudeTerminalHandover
      key={selected}
      locale={locale}
      surface={surface}
      size="sm"
      live={live}
      ready={online && controlReady && !busy && !providerDisabled}
      localAvailable={handoverFeatures?.["adopt-terminal"]?.available === true}
      forceAvailable={handoverFeatures?.["handover-terminal"]?.available === true}
      unavailableReason={
        handoverReason ? claudeConnectionReason(locale, handoverReason, surface) : undefined
      }
      onAdopt={() => runSessionAction("adopt-terminal")}
      onTransfer={(turnId) =>
        runSessionAction("handover-terminal", {
          handoffConfirmed: true,
          ...(turnId ? { turnId } : {}),
        })
      }
    />
  );
  const refusedStale =
    fromCard && notice === "interactionExpired"
      ? ("expired" as const)
      : fromCard && notice === "interactionHandledElsewhere"
        ? ("handled-elsewhere" as const)
        : undefined;
  return (
    <InteractionDock
      key={selected}
      locale={locale}
      surface={surface}
      terminalAction={terminalAction}
      items={cards.filter(
        (item) =>
          item.kind !== "question" ||
          !item.readOnly ||
          !history?.some(
            (event) =>
              event.id === item.request.requestId &&
              (!event.turn_id || event.turn_id === item.request.turnId) &&
              (event.questionnaire?.status === "answered" ||
                event.questionnaire?.status === "closed"),
          ),
      )}
      busy={busy}
      failure={fromCard && notice === "notDispatched" ? t.sendFailed : undefined}
      refusedStale={refusedStale}
      vanished={vanished}
      focusKey={isInteraction(modal) ? interactionKey(modal) : undefined}
      onFocused={focused}
      onChoose={(item, choice) => {
        const approval = approvals.get(item.key);
        return choice.nativeDecision !== undefined
          ? control("approve", approval, undefined, undefined, undefined, {
              nativeDecision: choice.nativeDecision,
            })
          : control("approve", approval, choice.decision);
      }}
      onAnswer={(item, answers, answerNotes) =>
        access.answerNotesVersion === 1 && answerNotes
          ? control("answer", undefined, undefined, questions.get(item.key), answers, {
              answerNotes,
            })
          : control("answer", undefined, undefined, questions.get(item.key), answers)
      }
    />
  );
}
