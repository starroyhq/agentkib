import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  replyToInteraction,
  type InteractionReply,
  type InteractionReplyResult,
} from "@agentkib/web-client";
import { useSession } from "@/features/conversation/web-session-context";
import {
  forgetPending,
  pendingScope,
  readPending,
  reconcileControlReceipt,
  rememberPending,
  subscribePending,
  useTerminalGoneStore,
  type PendingControl,
  type TerminalGoneStore,
} from "@agentkib/session-ui";
import { subscribeSessionInvalidation } from "@agentkib/conversation-state";

/** How long an answered request stays off the home while the catalog catches up. */
const ANSWERED_GRACE = 15_000;
const WAITING = new Set(["awaiting-approval", "waiting-input"]);

export interface HomeReplies {
  /** Sessions whose last control may or may not have run; the home lists them as to verify. */
  unconfirmed: ReadonlySet<string>;
  /** Sessions answered from the home that the catalog still reports as waiting. */
  answered: ReadonlySet<string>;
  reply: (
    session: { id: string; agent: string },
    reply: InteractionReply,
  ) => Promise<InteractionReplyResult>;
  /** The session no longer waits for anything this home showed. */
  markAnswered: (sessionId: string) => void;
  /** Long-lived store holding per-request terminal-gone records across card mounts. */
  terminalGone?: TerminalGoneStore;
}

/**
 * Answering approvals and questions from the home: the same checks and kept identities as the
 * session view, through `replyToInteraction`. A decision whose outcome is unknown is never sent
 * again; its session is listed as to verify until the host's receipt settles it.
 */
export function useHomeReplies(
  sessions: readonly { id: string; continuation?: { status: string } }[],
): HomeReplies {
  const { client, access, origin } = useSession();
  const terminalGone = useTerminalGoneStore();
  const scope =
    access?.status === "approved" && access.device?.id
      ? pendingScope(origin, access.device.id)
      : undefined;
  const receiptBinding = JSON.stringify([scope, access?.bootId]);
  const latestBinding = useRef(receiptBinding);
  latestBinding.current = receiptBinding;
  const [kept, setKept] = useState<PendingControl[]>([]);
  useEffect(() => {
    if (!scope) return;
    const read = () => {
      try {
        setKept(readPending(scope));
      } catch {
        setKept([]);
      }
    };
    read();
    return subscribePending(read);
  }, [scope]);

  // While a decision is on its way its identity is kept, but its outcome is not unknown yet.
  const [replying, setReplying] = useState<ReadonlySet<string>>(() => new Set());
  const replyingRef = useRef(replying);
  useEffect(() => {
    replyingRef.current = replying;
  });
  const [lost, setLost] = useState<ReadonlySet<string>>(() => new Set());
  const [answeredAt, setAnsweredAt] = useState<ReadonlyMap<string, number>>(() => new Map());

  useEffect(() => {
    if (!scope) return;
    let cancelled = false;
    const current = () => !cancelled && latestBinding.current === receiptBinding;
    // A kept approval or answer settles once the host's receipt says whether it ran.
    const settle = async () => {
      let entries: PendingControl[];
      try {
        entries = readPending(scope).filter(
          (entry) =>
            (entry.kind === "approve" || entry.kind === "answer") &&
            !!entry.sessionId &&
            !replyingRef.current.has(entry.sessionId),
        );
      } catch {
        return;
      }
      for (const entry of entries) {
        if (!current()) return;
        try {
          const outcome = await reconcileControlReceipt(client, scope, entry, current);
          if (!current()) return;
          if (outcome && !entry.interaction && outcome.status !== "unknown")
            forgetPending(scope, entry.requestId);
        } catch {
          // The identity stays until a receipt settles it.
        }
      }
    };
    void settle();
    // The host wakes receipt checks when a request settles, even after its HTTP timeout.
    const stop = subscribeSessionInvalidation(client, (_id, domains) => {
      if (domains.includes("receipts")) void settle();
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [scope, client, receiptBinding]);

  useEffect(() => {
    if (!answeredAt.size) return;
    const still = (id: string, at: number) =>
      Date.now() - at < ANSWERED_GRACE &&
      WAITING.has(sessions.find((session) => session.id === id)?.continuation?.status ?? "");
    const next = new Map([...answeredAt].filter(([id, at]) => still(id, at)));
    if (next.size !== answeredAt.size) {
      setAnsweredAt(next);
      return;
    }
    const timer = setTimeout(
      () => setAnsweredAt((current) => new Map([...current].filter(([id, at]) => still(id, at)))),
      ANSWERED_GRACE,
    );
    return () => clearTimeout(timer);
  }, [answeredAt, sessions]);

  const reply = useCallback(
    async (session: { id: string; agent: string }, value: InteractionReply) => {
      setReplying((current) => new Set(current).add(session.id));
      try {
        const result = await replyToInteraction(
          client,
          session,
          value,
          scope
            ? {
                remember: (entry) => rememberPending(scope, entry),
                forget: (requestId, status) => forgetPending(scope, requestId, status),
              }
            : undefined,
        );
        // Without a kept identity only this page remembers that the outcome is unknown.
        if (result.status === "unknown" && !result.durable)
          setLost((current) => new Set(current).add(session.id));
        return result;
      } finally {
        setReplying((current) => {
          const next = new Set(current);
          next.delete(session.id);
          return next;
        });
      }
    },
    [client, scope],
  );
  const markAnswered = useCallback(
    (sessionId: string) => setAnsweredAt((current) => new Map(current).set(sessionId, Date.now())),
    [],
  );

  const unconfirmed = useMemo(
    () =>
      new Set([
        ...kept.flatMap((entry) =>
          entry.sessionId && !replying.has(entry.sessionId) ? [entry.sessionId] : [],
        ),
        ...lost,
      ]),
    [kept, replying, lost],
  );
  const answered = useMemo(() => new Set(answeredAt.keys()), [answeredAt]);
  return { unconfirmed, answered, reply, markAnswered, terminalGone };
}
