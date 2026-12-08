import { useCallback, useEffect, useState } from "react";
import { sessionProviderDeclaration, type InteractionReply, type Live } from "@agentkib/web-client";
import { agentName } from "@agentkib/agent-identity";
import {
  answerRequestBody,
  homeSessionCopy,
  interactionCardCopy,
  InteractionDock,
  LoadingSkeleton,
  sessionInteractionItems,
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
  const { locale, client, access } = useSession();
  const copy = homeSessionCopy(locale);
  const t = interactionCardCopy(locale);
  const [live, setLive] = useState<Live>();
  const [state, setState] = useState<"loading" | "ready" | "gone" | "handled-elsewhere" | "failed">(
    "loading",
  );
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const value = await client.live(session.id, signal);
        if (signal?.aborted) return undefined;
        setLive(value);
        setState(value.approvals.length || value.questions?.length ? "ready" : "gone");
        return value;
      } catch {
        if (!signal?.aborted) setState("failed");
        return undefined;
      }
    },
    [client, session.id],
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  if (state === "loading" || (state === "ready" && !access))
    return <LoadingSkeleton label={copy.loadingRequest} />;
  if (state !== "ready" || !live || !access)
    return (
      <p role="status" className="text-xs text-muted-foreground">
        {state === "failed"
          ? copy.readFailed
          : state === "handled-elsewhere"
            ? copy.requestHandledElsewhere
            : copy.requestGone}
      </p>
    );

  const { items, approvals, questions } = sessionInteractionItems(live, access, {
    locale,
    sessionId: session.id,
    agent: agentName(session.agent),
    workspacePath,
    connection: sessionProviderDeclaration(session.agent)?.connection?.kind,
    // Stopping the turn stays in the session view's composer.
    canStop: false,
    ready: !busy && !offline,
    uncertain: false,
  });
  const send = async (reply: InteractionReply) => {
    setBusy(true);
    setFailure(undefined);
    try {
      const result = await replies.reply(session, reply);
      if (result.status === "accepted") {
        const next = await load();
        if (!next?.approvals.length && !next?.questions?.length) {
          replies.markAnswered(session.id);
          onClose();
        }
        return true;
      }
      if (result.status === "unknown") {
        onClose();
        return false;
      }
      if (result.status === "gone") {
        const goneLabel =
          result.stale === "handled-elsewhere" ? copy.requestHandledElsewhere : copy.requestGone;
        const next = await load();
        if (next && (next.approvals.length || next.questions?.length)) {
          setFailure(goneLabel);
        } else {
          setState(result.stale === "handled-elsewhere" ? "handled-elsewhere" : "gone");
        }
        return false;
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
        items={items}
        busy={busy}
        failure={failure}
        onDismiss={onClose}
        onChoose={(item, choice) => {
          const approval = approvals.get(item.key);
          if (!approval) return false;
          if (choice.nativeDecision !== undefined)
            return send({ kind: "approve", approval, nativeDecision: choice.nativeDecision });
          return choice.decision === undefined
            ? false
            : send({ kind: "approve", approval, decision: choice.decision });
        }}
        onAnswer={(item, answers, answerNotes) => {
          const question = questions.get(item.key);
          if (!question) return false;
          return send({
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
