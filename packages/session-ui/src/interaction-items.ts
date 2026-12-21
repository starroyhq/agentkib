import type { Live, SessionProviderDeclaration } from "@agentkib/web-client";
import { sessionApprovalRuntime } from "./agents/session-approvals";
import { interactionRiskCopy } from "./interaction-risk-copy";
import { interactionOutcomeKey } from "./interaction-outcomes";
import type { InteractionDockItem, InteractionNotice } from "./interaction-card";
import type { SessionSurface } from "./session-surface-copy";
import {
  approvalCardModel,
  fillCopy,
  interactionCardCopy,
  observedQuestionRequest,
  type InteractionApproval,
  type InteractionCardCopy,
  type InteractionLocale,
  type InteractionQuestionRequest,
} from "./interaction-model";

/** The access fields that decide what this device may do with a request. */
export interface InteractionItemsAccess {
  bootId: string;
  experimentalEnabled: boolean;
  answerNotesVersion?: number;
  device?: { approve: boolean; send: boolean; extendedApproval?: boolean };
}

/** The session state fields the cards are built from. */
export interface InteractionItemsLive<
  A extends InteractionApproval = InteractionApproval,
  Q extends InteractionQuestionRequest = InteractionQuestionRequest,
> {
  revision: number;
  approvals: A[];
  questions?: Q[];
  executionMode?: string | null;
  execution?: Live["execution"];
  pendingInteractions?: Live["pendingInteractions"];
}

export interface InteractionItemsContext {
  locale: InteractionLocale;
  surface?: SessionSurface;
  sessionId: string;
  /** Display name of the session's Agent, such as "Codex". */
  agent: string;
  workspacePath?: string;
  connection?: NonNullable<SessionProviderDeclaration["connection"]>["kind"];
  /** Compact action queues put available decisions before informational ACP cards. */
  actionQueue?: boolean;
  /** Whether the composer offers Stop for this turn; outside the session view it does not. */
  canStop: boolean;
  /** Connected and ready for controls; otherwise the cards only show the requests. */
  ready: boolean;
  blocked?: (kind: "approve" | "answer") => boolean;
  /** The last decision's outcome is unknown; nothing is sent again until it is known. */
  uncertain: boolean;
}

const unavailableAcpCopy = {
  "zh-CN": ["此审批无法在 AgentKib 中处理。", "可以停止本轮。"],
  "zh-Hant": ["此核准請求無法在 AgentKib 中處理。", "可以停止本輪。"],
  "en-US": ["This approval can't be handled in AgentKib.", "You can stop this turn."],
  "ja-JP": ["この承認リクエストは AgentKib で処理できません。", "このターンを停止できます。"],
} as const;

export function isUnavailableAcpApproval(approval: InteractionApproval): boolean {
  return (
    approval.method === "session/request_permission" &&
    !approval.supported &&
    !!approval.unsupportedReason
  );
}

/** Stable key of one request in the session's queue of approvals and questions. */
export function interactionKey(request: InteractionApproval | InteractionQuestionRequest) {
  return interactionOutcomeKey("questions" in request ? "answer" : "approve", request);
}

export function collapsedInteractionText(item: InteractionDockItem, t: InteractionCardCopy) {
  if (item.kind === "approval") return `${t.waitingApproval} · ${item.model.summary}`;
  const first = Array.isArray(item.request.questions) ? item.request.questions[0] : undefined;
  return first && typeof first.question === "string"
    ? `${t.waitingAnswer} · ${first.question}`
    : t.waitingAnswer;
}

/**
 * A session's waiting approvals and questions as cards, in the order they arrived. Every Agent
 * uses the same cards; this decides what this device may do with each request and says why when
 * it cannot. The maps give back the exact request each card shows, which is what gets decided.
 */
export function sessionInteractionItems<
  A extends InteractionApproval,
  Q extends InteractionQuestionRequest,
>(
  live: InteractionItemsLive<A, Q>,
  access: InteractionItemsAccess,
  context: InteractionItemsContext,
): { items: InteractionDockItem[]; approvals: Map<string, A>; questions: Map<string, Q> } {
  const { locale, agent, ready, uncertain } = context;
  const t = interactionCardCopy(locale, context.surface);
  // Managed ACP sessions can live in a private slot with no external approval UI.
  const unsupported =
    context.connection === "acp" ? interactionCardCopy(locale, "web").unsupported : t.unsupported;
  const native = sessionApprovalRuntime(live, context.connection);
  const handleThere = native?.handleThere?.(locale);
  const elsewhere = (supported: boolean): InteractionNotice | undefined =>
    !supported && handleThere ? { tone: "terminal", text: handleThere } : undefined;
  const approvals = new Map<string, A>();
  const questions = new Map<string, Q>();
  const source = context.actionQueue
    ? [
        ...live.approvals.filter((approval) => !isUnavailableAcpApproval(approval)),
        ...live.approvals.filter(isUnavailableAcpApproval),
      ]
    : live.approvals;
  const items: InteractionDockItem[] = [
    ...source.map((approval): InteractionDockItem => {
      const key = interactionKey(approval);
      const model = approvalCardModel(approval, {
        locale,
        agent,
        workspacePath: context.workspacePath,
        canStop: context.canStop,
      });
      if (native?.owner === "terminal" && approval.method === "claude/can_use_tool") {
        const description = live.pendingInteractions?.find(
          ({ kind, binding }) =>
            kind === "approval" &&
            binding.sessionId === context.sessionId &&
            binding.turnId === approval.turnId &&
            binding.requestId === approval.requestId &&
            binding.revision === live.revision,
        );
        return {
          kind: "approval",
          key,
          model,
          enabled: false,
          terminalOwned: true,
          ...(description ? { risk: interactionRiskCopy(locale, description.risk) } : {}),
        };
      }
      approvals.set(key, approval);
      const permitted =
        !!access.experimentalEnabled &&
        !!access.device?.approve &&
        (!approval.decisionOptions?.length || !!access.device.extendedApproval);
      const [unavailable, stop] = unavailableAcpCopy[locale];
      const canStop =
        ready && !uncertain && context.canStop && access.experimentalEnabled && access.device?.send;
      const notice =
        elsewhere(approval.supported) ??
        (isUnavailableAcpApproval(approval)
          ? {
              tone: "neutral" as const,
              text: canStop ? [unavailable, stop].join(locale === "en-US" ? " " : "") : unavailable,
            }
          : !approval.supported || !model.choices.length
            ? { tone: "neutral" as const, text: fillCopy(unsupported, { agent }) }
            : !permitted
              ? { tone: "lock" as const, text: t.noApprovePermission }
              : uncertain
                ? { tone: "pending" as const, text: t.uncertain }
                : undefined);
      return {
        kind: "approval",
        key,
        model,
        enabled: !notice && ready && !context.blocked?.("approve"),
        notice,
      };
    }),
    ...(live.questions ?? []).map((question): InteractionDockItem => {
      const key = interactionKey(question);
      const terminalOwned = native?.owner === "terminal";
      if (terminalOwned && observedQuestionRequest(question))
        return {
          kind: "question",
          key,
          request: question,
          enabled: false,
          readOnly: true,
          terminalOwned: true,
        };
      questions.set(key, question);
      const permitted = !!access.experimentalEnabled && !!access.device?.send;
      const notice =
        elsewhere(question.supported) ??
        (!question.supported
          ? undefined
          : !permitted
            ? { tone: "lock" as const, text: t.noSendPermission }
            : uncertain
              ? { tone: "pending" as const, text: t.uncertain }
              : undefined);
      return {
        kind: "question",
        key,
        request: question,
        enabled: !notice && question.supported && ready && !context.blocked?.("answer"),
        ...(access.answerNotesVersion === 1 ? { answerNotes: true as const } : {}),
        ...(terminalOwned ? { terminalOwned: true as const } : {}),
        notice,
        answerContext: {
          sessionId: context.sessionId,
          bootId: access.bootId,
          expectedRevision: live.revision,
        },
      };
    }),
  ];
  return { items, approvals, questions };
}
