import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  CornerDownRight,
  ListEnd,
  ListPlus,
  Paperclip,
  Pause,
  Pencil,
  Trash2,
} from "lucide-react";
import {
  ApiError,
  sessionMessageFits,
  sessionMessageLimit,
  type Access,
  type ConversationSessionSummary,
  type Live,
  type ResolvedHistoryReference,
  type SessionCapabilities,
  type SessionQueue,
  type WebClient,
} from "@agentkib/web-client";
import { subscribeSessionInvalidation } from "@agentkib/conversation-state";
import {
  canDeleteLockedQueue,
  canReadSessionQueue,
  lockedClaudeQueue,
  moveQueuedItemUp,
  queueActionGranted,
  queueItemPending,
  queueItemPreview,
  reorderableQueueItems,
  sessionQueuePanel,
  type SessionQueuePanelAgent,
} from "../../agents/session-queue";
import type { InteractionLocale } from "../../interaction-model";
import { isSendEnter, useEnterSends } from "../../session-composer-input";
import { resolveSessionProvider } from "../../session-provider";
import { retryBusyRead } from "../../session-read-retry";
import { useSessionPlatform } from "../../session-platform";
import { sessionCopy, sessionCopyForSurface } from "./session-copy";
import { sessionAgentCopy } from "./session-agent-copy";

type QueueControl = "update" | "delete" | "reorder" | "steer" | "pause" | "resume";
type QueueAction = `queue-${QueueControl}`;
type QueueFields = { queuedSubmissionId?: string; queuedSubmissionIds?: string[]; text?: string };

type SendQueueSession = {
  selected: string;
  client: WebClient;
  capabilities?: SessionCapabilities;
  runSessionAction: (action: QueueAction | "queue-add", fields?: QueueFields) => Promise<unknown>;
  busy: boolean;
  online: boolean;
  controlReady: boolean;
  locale: InteractionLocale;
  access?: Access | null;
  live?: Live;
};

export function SessionSendQueue({
  agent,
  session,
  composerLocked = false,
}: {
  agent: SessionQueuePanelAgent;
  session: SendQueueSession;
  composerLocked?: boolean;
}) {
  const {
    kind,
    components: { Button, Textarea },
  } = useSessionPlatform();
  const {
    selected,
    client,
    capabilities,
    runSessionAction,
    busy,
    online,
    controlReady,
    locale,
    access,
    live,
  } = session;
  const limit = sessionMessageLimit(access?.messageTextLimitBytes, live?.messageTextLimitBytes);
  const copy = sessionCopyForSurface(locale, kind);
  const agentCopy = sessionAgentCopy[locale];
  const panel = sessionQueuePanel(
    agent,
    resolveSessionProvider({ id: selected, agent }, capabilities),
    live?.sessionId === selected ? live.executionMode : undefined,
  );
  const serial = panel?.serial === true;
  const locked = composerLocked || (live?.sessionId === selected && lockedClaudeQueue(live));
  // An automatic queue can drain at a turn boundary without a local action.
  const automaticTurn = panel?.automatic && live?.sessionId === selected ? live.turnId : undefined;
  const queueList =
    capabilities?.sessionId === selected ? capabilities.features["queue-list"] : undefined;
  const readable =
    canReadSessionQueue(panel, selected, capabilities, access) &&
    (!panel?.automatic || queueList?.available === true);
  const scope = JSON.stringify([selected, agent, access?.bootId, access?.device?.id]);
  const authority = useMemo(() => ({ client, scope, readable }), [client, scope, readable]);
  const [snapshot, setSnapshot] = useState<{
    authority: typeof authority;
    queue?: SessionQueue;
    error?: string;
  }>();
  const [edit, setEdit] = useState<{ authority: typeof authority; id: string; text: string }>();
  const editing = edit?.authority === authority ? edit.id : undefined;
  const composing = useRef(false);
  const enterSaves = useEnterSends();
  useEffect(() => {
    composing.current = false;
  }, [editing, authority]);
  const text = edit?.authority === authority ? edit.text : "";
  const [operation, setOperation] = useState(false);
  const [reload, setReload] = useState(0);
  const current = snapshot?.authority === authority ? snapshot : undefined;
  const queue = current?.queue;
  const error = current?.error;
  // The live state changes with every streamed chunk; the queue is read again only when the
  // host says it changed. DSH reports a queued message before the host has finished the
  // control that queued it, and the host turns reads away until then, so a settled control
  // ("receipts") is a reason to read again too.
  useEffect(() => {
    if (!readable) return;
    return subscribeSessionInvalidation(client, (id, domains) => {
      if ((!id || id === selected) && (domains.includes("queue") || domains.includes("receipts")))
        setReload((n) => n + 1);
    });
  }, [client, selected, readable]);
  // The composer mounts one per session, so nothing carries over from another session.
  useEffect(() => {
    if (!readable) return;
    const abort = new AbortController();
    retryBusyRead(() => client.sessionQueue(selected, agent, abort.signal), abort.signal).then(
      (value) => {
        if (abort.signal.aborted || (value.sessionId && value.sessionId !== selected)) return;
        setSnapshot({ authority, queue: value });
      },
      (reason) => {
        if (abort.signal.aborted) return;
        // Keep the last known items in view; the note says they may be out of date.
        setSnapshot((prior) => ({
          authority,
          queue: prior?.authority === authority ? prior.queue : undefined,
          error:
            reason instanceof ApiError && reason.code === "queue_too_large"
              ? copy.queueTooLarge
              : copy.unavailableQueue,
        }));
      },
    );
    return () => abort.abort();
  }, [
    client,
    selected,
    agent,
    readable,
    reload,
    automaticTurn,
    authority,
    copy.queueTooLarge,
    copy.unavailableQueue,
  ]);
  if (!panel) return null;
  const paused =
    (queue?.paused === true || queue?.requiresResume === true) &&
    (queue.data.some((item) => item.status !== "dispatched") ||
      (live?.schedule?.reason === "scheduled-input-unconfirmed" &&
        !live.schedule.requiresReconcile)) &&
    live?.schedule?.reason !== "released" &&
    live?.state?.lease.reason !== "takeover-unconfirmed";
  const reorderable = reorderableQueueItems(queue?.data, panel);
  const enabled = (action: QueueControl) =>
    !!(
      access?.experimentalEnabled &&
      !busy &&
      !operation &&
      online &&
      (locked
        ? action === "delete" && canDeleteLockedQueue(live, capabilities, access)
        : controlReady) &&
      readable &&
      !error &&
      queueActionGranted(panel, action, access) &&
      capabilities?.sessionId === selected &&
      capabilities.features[`queue-${action}`]?.available
    );
  async function run(action: QueueControl, fields?: QueueFields) {
    if (!enabled(action)) return;
    setOperation(true);
    try {
      if (await runSessionAction(`queue-${action}`, fields)) {
        setEdit(undefined);
        if (serial || (action === "reorder" && !panel?.automatic)) setReload((n) => n + 1);
      }
    } finally {
      setOperation(false);
    }
  }
  if (!readable) {
    if (locked || (panel.automatic && !queueList)) return null;
    return (
      <div className="mx-4">
        <Button type="button" size="sm" variant="ghost" disabled>
          {copy.queue}
        </Button>
      </div>
    );
  }
  if (!queue?.data.length && (locked || (!paused && !error))) return null;
  return (
    // Opaque: the conversation scrolls behind the composer area.
    <div
      className={`border bg-card px-3 pt-1 text-sm ${composerLocked ? "rounded-2xl pb-1" : "mx-4 -mb-6 rounded-t-2xl border-b-0 pb-6"}`}
    >
      {error && (
        <p role="status" className="py-1 text-xs text-muted-foreground">
          {error}
        </p>
      )}
      {paused && !locked && (
        <div className="flex min-h-9 items-center justify-between gap-2">
          <span role="status" className="min-w-0 text-xs text-muted-foreground">
            {agentCopy.queuePaused}
          </span>
          {panel.actions.includes("resume") && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={!enabled("resume")}
              onClick={() => void run("resume")}
            >
              {agentCopy.resumeQueue}
            </Button>
          )}
        </div>
      )}
      {!locked && !paused && !!queue?.data.length && panel.actions.includes("pause") && (
        <div className="flex justify-end">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-7 gap-1.5 text-muted-foreground"
            disabled={!enabled("pause")}
            onClick={() => void run("pause")}
          >
            <Pause size={14} aria-hidden="true" />
            {agentCopy.pauseQueue}
          </Button>
        </div>
      )}
      <ul aria-label={copy.queue} className="empty:hidden">
        {queue?.data.map((item) => {
          const pending = queueItemPending(item, panel);
          const preview = queueItemPreview(item.text);
          const editable = pending || (!panel.strictItemActions && !serial && !panel.automatic);
          const removable = panel.strictItemActions
            ? (item.actions?.delete?.available ?? pending)
            : editable ||
              (item.status === "unknown" && (!panel.automatic || item.actions?.delete?.available));
          const editableText =
            editable && !item.hasAttachments && item.actions?.update?.available !== false;
          const canEdit = editableText && enabled("update");
          const canSave = canEdit && !!text.trim() && sessionMessageFits(text, limit);
          const canRemove =
            (locked ? item.status === "pending" : removable) &&
            enabled("delete") &&
            item.actions?.delete?.available !== false;
          const canSteer =
            pending &&
            enabled("steer") &&
            (panel.strictItemActions
              ? item.actions?.steer?.available === true
              : item.actions?.steer?.available !== false);
          const reorderIndex = reorderable.findIndex((entry) => entry.id === item.id);
          const canMoveUp = reorderIndex > 0 && enabled("reorder");
          return (
            <li
              key={item.id}
              className={`flex min-h-10 min-w-0 items-center gap-1 ${locked && !canRemove ? "text-muted-foreground" : ""}`}
            >
              <ListEnd
                size={16}
                aria-hidden="true"
                className="mr-1 shrink-0 text-muted-foreground"
              />
              {!locked && editing === item.id && editableText ? (
                <form
                  className="flex min-w-0 flex-1 items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (canSave) void run("update", { queuedSubmissionId: item.id, text });
                  }}
                >
                  <Textarea
                    aria-label={copy.text}
                    className="max-h-40 min-w-0 flex-1 resize-y overflow-y-auto"
                    value={text}
                    autoFocus
                    onChange={(event) =>
                      setEdit({ authority, id: item.id, text: event.target.value })
                    }
                    onCompositionStart={() => {
                      composing.current = true;
                    }}
                    onCompositionEnd={() => {
                      composing.current = false;
                    }}
                    onBlur={() => {
                      composing.current = false;
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        setEdit(undefined);
                        return;
                      }
                      if (!enterSaves || !isSendEnter(event, composing.current)) return;
                      event.preventDefault();
                      if (!event.repeat && canSave) event.currentTarget.form?.requestSubmit();
                    }}
                  />
                  <Button type="submit" size="sm" variant="outline" disabled={!canSave}>
                    {copy.queueSave}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setEdit(undefined)}
                  >
                    {copy.cancel}
                  </Button>
                </form>
              ) : (
                <>
                  {/* DSH edits text only, so a message with images can be withdrawn but not edited. */}
                  {item.hasAttachments && (
                    <span className="shrink-0 text-muted-foreground">
                      <Paperclip size={14} role="img" aria-label={copy.queueAttachments} />
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate" title={preview}>
                    {preview || (item.hasAttachments ? "" : item.id)}
                  </span>
                  {item.status === "unknown" && (
                    <span
                      role="status"
                      className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground"
                    >
                      {agentCopy.queueItemUnconfirmed}
                    </span>
                  )}

                  {!locked && (!panel.automatic || panel.actions.includes("steer")) && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="size-8 shrink-0 text-muted-foreground"
                      aria-label={copy.queueSteerItem}
                      title={canSteer ? copy.steer : undefined}
                      disabled={!canSteer}
                      onClick={() => canSteer && void run("steer", { queuedSubmissionId: item.id })}
                    >
                      <CornerDownRight size={16} aria-hidden="true" />
                    </Button>
                  )}

                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="size-8 shrink-0 text-muted-foreground"
                    aria-label={copy.queueDelete}
                    title={canRemove ? copy.queueDelete : undefined}
                    disabled={!canRemove}
                    onClick={() => canRemove && void run("delete", { queuedSubmissionId: item.id })}
                  >
                    <Trash2 size={16} aria-hidden="true" />
                  </Button>

                  {!locked && (
                    <>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-8 shrink-0 text-muted-foreground"
                        aria-label={copy.queueUp}
                        title={canMoveUp ? copy.queueUp : undefined}
                        disabled={!canMoveUp}
                        onClick={() =>
                          canMoveUp &&
                          void run("reorder", {
                            queuedSubmissionIds: moveQueuedItemUp(reorderable, reorderIndex),
                          })
                        }
                      >
                        <ArrowUp size={16} aria-hidden="true" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-8 shrink-0 text-muted-foreground"
                        aria-label={copy.queueEditItem}
                        title={canEdit ? copy.queueEditItem : undefined}
                        disabled={!canEdit}
                        onClick={() =>
                          canEdit && setEdit({ authority, id: item.id, text: item.text ?? "" })
                        }
                      >
                        <Pencil size={16} aria-hidden="true" />
                      </Button>
                    </>
                  )}
                </>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Queue controls for a basic composer. The current session and device own the pending draft. */
export function useBasicSendQueue(
  session: SendQueueSession & {
    current?: ConversationSessionSummary;
    historyReferences?: readonly ResolvedHistoryReference[];
    message: string;
    setMessage(value: string): void;
  },
) {
  const {
    components: { Button },
  } = useSessionPlatform();
  const {
    access,
    busy,
    capabilities,
    runSessionAction: dispatch,
    controlReady,
    current,
    historyReferences = [],
    live,
    locale,
    message,
    online,
    selected,
    setMessage,
  } = session;
  const panel =
    current?.id === selected
      ? sessionQueuePanel(current.agent, resolveSessionProvider(current, capabilities))
      : undefined;
  if (panel?.surface !== "basic") return {};

  const text = message.trim();
  const limit = sessionMessageLimit(access?.messageTextLimitBytes, live?.messageTextLimitBytes);
  const readable = canReadSessionQueue(panel, selected, capabilities, access);
  const canQueue =
    access?.experimentalEnabled &&
    online &&
    !busy &&
    controlReady &&
    readable &&
    queueActionGranted(panel, "add", access) &&
    capabilities?.features["queue-add"]?.available === true &&
    !!text &&
    sessionMessageFits(text, limit) &&
    !historyReferences.length;
  const label = sessionCopy[locale].queueAdd;
  return {
    list: (
      <SessionSendQueue
        key={JSON.stringify([selected, access?.bootId, access?.device?.id])}
        agent={panel.agent}
        session={session}
      />
    ),
    action: panel.actions.includes("add") && (
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label={label}
        title={canQueue ? label : undefined}
        disabled={!canQueue}
        onClick={() => {
          if (canQueue)
            void dispatch("queue-add", { text }).then((result) => {
              if (result) setMessage("");
            });
        }}
      >
        <ListPlus size={16} aria-hidden="true" />
      </Button>
    ),
  };
}
