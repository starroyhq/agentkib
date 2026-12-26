import { useCallback, useEffect, useState } from "react";
import { sessionProviderDeclaration, type InteractionReply, type Live } from "@agentkib/web-client";
import { agentName } from "@agentkib/agent-identity";
import {
  answerRequestBody,
  homeSessionCopy,
  interactionCardCopy,
  InteractionDock,
  interactionKey,
  LoadingSkeleton,
  sessionInteractionItems,
  terminalGoneAuthScope,
  useTerminalGoneInteractions,
  useShallowSupportGate,
  type InteractionDockItem,
} from "@agentkib/session-ui";
import { useSession } from "@/features/conversation/web-session-context";
import type { HomeReplies } from "./home-replies";

/**
 * A waiting approval or question opened in its home row: the session view's card, answered
 * through the same checks. Once nothing waits the row folds; a decision whose outcome is unknown
 * folds it too, and the row then asks the person to verify the result. While the connection is
 * lost the card only shows the request.
 */
export function HomeInteraction({
  session,
  workspacePath,
  replies,
  offline,
  onClose,
}: {
  session: { id: string; agent: string };
  workspacePath?: string;
  replies: HomeReplies;
  offline: boolean;
  onClose: () => void;
}) {
  const { locale, client, access, origin } = useSession();
  const copy = homeSessionCopy(locale);
  const t = interactionCardCopy(locale);
  const shallowGate = useShallowSupportGate(client, session.id, session.agent);
  const [live, setLive] = useState<Live>();
  const [state, setState] = useState<"loading" | "ready" | "gone" | "failed">("loading");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const load = useCallback(async () => {
    try {
      const value = await client.live(session.id);
      setLive(value);
      setState(value.approvals.length || value.questions?.length ? "ready" : "gone");
      return value;
    } catch {
      setState("failed");
      return undefined;
    }
  }, [client, session.id]);
  useEffect(() => {
    const controller = new AbortController();
    client.live(session.id, controller.signal).then(
      (value) => {
        if (controller.signal.aborted) return;
        setLive(value);
        setState(value.approvals.length || value.questions?.length ? "ready" : "gone");
      },
      () => {
        if (!controller.signal.aborted) setState("failed");
      },
    );
    return () => controller.abort();
  }, [client, session.id]);

  const built =
    live && access
      ? sessionInteractionItems(live, access, {
          locale,
          sessionId: session.id,
          agent: agentName(session.agent),
          workspacePath,
          connection: sessionProviderDeclaration(session.agent)?.connection?.kind,
          // Stopping the turn stays in the session view's composer.
          actionQueue: true,
          canStop: false,
          ready: !busy && !offline && !shallowGate.blocked,
          uncertain: false,
        })
      : undefined;
  const terminalGone = useTerminalGoneInteractions(built?.items ?? [], {
    store: replies.terminalGone,
    authScope: terminalGoneAuthScope(origin, access),
    sessionId: session.id,
    onEmpty: ({ deferredAnswered }) => {
      if (deferredAnswered) replies.markAnswered(session.id);
      onClose();
    },
  });

  if (state === "loading" || (state === "ready" && !access))
    return <LoadingSkeleton label={copy.loadingRequest} />;
  if (!terminalGone.items.length) {
    if (terminalGone.closedAfterExpiry) return null;
    return (
      <p role="status" className="text-xs text-muted-foreground">
        {state === "failed"
          ? copy.readFailed
          : terminalGone.lastStale === "handled-elsewhere"
            ? copy.requestHandledElsewhere
            : copy.requestGone}
      </p>
    );
  }
  if (!access || !built) return null;

  const { approvals, questions } = built;
  const send = async (item: InteractionDockItem, reply: InteractionReply) => {
    if (terminalGone.isGone(item.key)) return false;
    setBusy(true);
    setFailure(undefined);
    try {
      const result = await replies.reply(session, reply);
      if (result.status === "accepted") {
        const next = await load();
        const remaining = [
          ...(next?.approvals ?? []).map((approval) => interactionKey(approval)),
          ...(next?.questions ?? []).map((question) => interactionKey(question)),
        ].filter((key) => !terminalGone.isGone(key));
        if (!remaining.length) {
          if (terminalGone.isActiveGone()) {
            terminalGone.deferAnswered();
          } else {
            replies.markAnswered(session.id);
            onClose();
          }
        }
        return true;
      }
      if (result.status === "unknown") {
        onClose();
        return false;
      }
      if (result.status === "gone") {
        terminalGone.markGone(item, result.stale ?? "expired");
        await load();
        return true;
      }
      setFailure(t.sendFailed);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {offline && (
        <p role="status" className="text-xs text-muted-foreground">
          {copy.disconnected}
        </p>
      )}
      <InteractionDock
        embedded
        locale={locale}
        items={terminalGone.items}
        focusKey={terminalGone.focusKey}
        busy={busy}
        failure={failure}
        onDismiss={onClose}
        onChoose={(item, choice) => {
          const approval = approvals.get(item.key);
          if (!approval) return false;
          if (choice.nativeDecision !== undefined)
            return send(item, {
              kind: "approve",
              approval,
              nativeDecision: choice.nativeDecision,
            });
          return choice.decision === undefined
            ? false
            : send(item, { kind: "approve", approval, decision: choice.decision });
        }}
        onAnswer={(item, answers, answerNotes) => {
          const question = questions.get(item.key);
          if (!question) return false;
          return send(item, {
            kind: "answer",
            question,
            body: (context, requestId) =>
              answerRequestBody(
                question,
                answers,
                context,
                requestId,
                access.answerNotesVersion === 1 ? answerNotes : undefined,
              ),
          });
        }}
      />
    </>
  );
}
