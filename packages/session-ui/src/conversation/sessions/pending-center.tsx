import { Popover } from "@base-ui/react/popover";
import { Bell, ListTodo } from "lucide-react";
import { useEffect, useState } from "react";
import {
  isUnavailableAcpApproval,
  REMOTE_ERROR_CODES,
  type Access,
  type Approval,
  type ConversationSessionSummary,
  type Live,
  type UserQuestionRequest,
} from "@agentkib/web-client";
import type { HomeListNeed } from "../../home-sessions";
import { interactionCardCopy, type InteractionLocale } from "../../interaction-model";
import { useSessionPlatform } from "../../session-platform";
import { interactionCopy } from "../interactions/interaction-copy";
import { approvalSummary } from "./approval-summary";
import { userTodoCopy } from "../../user-todo/user-todo-copy";
import { UserTodoList } from "../../user-todo/user-todo-section";
import { useUserTodos } from "../../user-todo/use-user-todos";

export type PendingCenterCopy = Record<"pending" | "close" | "pendingEmpty", string>;

type PendingCenterSession = {
  access: Access | null | undefined;
  sessions: readonly ConversationSessionSummary[];
  excludedSessionIds?: ReadonlySet<string>;
  selected: string;
  live: Live | undefined;
  pendingSessions: Readonly<Record<string, boolean>>;
  locale: InteractionLocale;
  t: { untitled: string; approval: string; unknownTool: string };
  setModal(request: Approval | UserQuestionRequest): void;
};

const OPEN_PENDING_CENTER_EVENT = "agentkib:open-pending-center";

export function requestOpenPendingCenter() {
  window.dispatchEvent(new CustomEvent(OPEN_PENDING_CENTER_EVENT));
}

/** When supplied, the home's group controls which sessions the center counts and lists. */
export function PendingCenter({
  session,
  copy,
  onNavigate,
  onNavigateTodoSource,
  compact = false,
  needsYou,
}: {
  session: PendingCenterSession;
  copy: PendingCenterCopy;
  onNavigate(sessionId: string): void;
  onNavigateTodoSource?(sessionId: string): void;
  compact?: boolean;
  needsYou?: readonly { session: { id: string }; need: HomeListNeed }[];
}) {
  const {
    components: { Button },
    notifications: {
      pendingCenter: { compactClassName, showTriggerTitle, TriggerSlot },
    },
  } = useSessionPlatform();
  const {
    access,
    sessions,
    excludedSessionIds,
    selected,
    live,
    pendingSessions,
    locale,
    t,
    setModal,
  } = session;
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const handleOpen = () => setOpen(true);
    window.addEventListener(OPEN_PENDING_CENTER_EVENT, handleOpen);
    return () => window.removeEventListener(OPEN_PENDING_CENTER_EVENT, handleOpen);
  }, []);
  const approved = access?.status === "approved";
  const readable = new Map(
    sessions
      .filter(({ id, availability }) => availability === "readable" && !excludedSessionIds?.has(id))
      .map((item) => [item.id, item]),
  );
  const selectedLive = live?.sessionId === selected && readable.has(selected) ? live : undefined;
  const interactions = selectedLive
    ? [
        ...(selectedLive.approvals ?? []).filter((approval) => !isUnavailableAcpApproval(approval)),
        ...(selectedLive.questions ?? []),
      ]
    : [];
  const needs = new Map(
    needsYou
      ?.filter(({ need }) => need === "approval" || need === "question")
      .map(({ session, need }) => [session.id, need]),
  );
  const candidateIds = needsYou
    ? [...needs.keys()]
    : Object.keys(pendingSessions).filter((id) => pendingSessions[id]);
  const pendingIds = new Set(
    candidateIds.filter((id) => {
      const row = readable.get(id);
      if (!row) return false;
      if (id === selected && selectedLive) {
        if (interactions.length) return true;
        if (selectedLive.approvals?.some(isUnavailableAcpApproval)) return false;
      }
      return (
        row.continuation?.status !== "awaiting-approval" ||
        row.continuation.reason !== REMOTE_ERROR_CODES.interactionNotActionable
      );
    }),
  );
  if (!needsYou && interactions.length) pendingIds.add(selected);
  const todos = useUserTodos()?.summary;
  const todoWords = userTodoCopy(locale);
  const label = todos ? todoWords.groupTitle : copy.pending;
  const count = pendingIds.size + (todos?.count ?? 0);
  const showTrigger = approved && (open || count > 0 || !!todos?.entries.length);
  const card = interactionCardCopy(locale);
  const needLabel = (id: string) => {
    const need = needs.get(id);
    return need === "approval"
      ? card.waitingApproval
      : need === "question"
        ? card.waitingAnswer
        : undefined;
  };
  const trigger = (inWindow: boolean) =>
    showTrigger && (
      <Popover.Trigger
        render={<Button variant="ghost" />}
        data-conversation-pending-trigger
        className={compact ? compactClassName : "min-h-11"}
        aria-label={`${label}${count ? ` (${count})` : ""}`}
        title={showTriggerTitle ? label : undefined}
      >
        {compact ? inWindow ? <ListTodo size={18} /> : <Bell size={18} /> : label}
        {count > 0 && (
          <span
            aria-hidden="true"
            className={
              compact
                ? "absolute -top-0.5 -right-0.5 inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full border-2 border-background bg-primary px-0.5 text-[10px] leading-none font-semibold tabular-nums text-primary-foreground shadow-sm"
                : ""
            }
          >
            {count}
          </span>
        )}
      </Popover.Trigger>
    );
  return (
    <Popover.Root open={open && approved} onOpenChange={setOpen} modal={false}>
      {compact && TriggerSlot ? <TriggerSlot>{trigger}</TriggerSlot> : trigger(false)}
      {approved && (
        <Popover.Portal>
          <Popover.Positioner
            align="end"
            side="bottom"
            sideOffset={8}
            collisionPadding={8}
            className="z-[80]"
          >
            <Popover.Popup
              aria-label={label}
              className="max-h-[min(36rem,var(--available-height))] w-[27rem] max-w-[var(--available-width)] space-y-3 overflow-y-auto overscroll-contain rounded-xl border bg-popover p-3 text-popover-foreground shadow-lg outline-none"
            >
              {todos && (
                <section className="space-y-2">
                  <h2 className="text-sm font-semibold">
                    {todoWords.groupTitle} ({todos.count})
                  </h2>
                  <UserTodoList
                    locale={locale}
                    compact
                    showEmpty
                    sessions={[...readable.values()]}
                    onNavigate={(id) => {
                      setOpen(false);
                      (onNavigateTodoSource ?? onNavigate)(id);
                    }}
                  />
                </section>
              )}
              <section className="space-y-2">
                <h2 className="text-sm font-semibold">
                  {todoWords.pendingTitle} ({pendingIds.size})
                </h2>
                {!pendingIds.size && !todos && (
                  <p className="text-sm text-muted-foreground">{copy.pendingEmpty}</p>
                )}
                {Array.from(pendingIds).map((id) => (
                  <section key={id} className="space-y-2 rounded border p-3">
                    <Button
                      variant="ghost"
                      onClick={() => {
                        setOpen(false);
                        onNavigate(id);
                      }}
                    >
                      {readable.get(id)?.title || t.untitled}
                    </Button>
                    {needLabel(id) && (
                      <p className="text-xs text-muted-foreground">{needLabel(id)}</p>
                    )}
                    {id === selected &&
                      interactions.map((request) => (
                        <Button
                          variant="outline"
                          size="sm"
                          key={`${"questions" in request ? "q" : "a"}:${request.requestId}`}
                          onClick={() => {
                            setOpen(false);
                            setModal(request);
                          }}
                        >
                          {"questions" in request
                            ? `${interactionCopy[locale].title} · ${request.questions?.[0]?.question ?? ""}`
                            : `${t.approval} · ${approvalSummary(request, locale, t.unknownTool)}`}
                        </Button>
                      ))}
                  </section>
                ))}
              </section>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      )}
    </Popover.Root>
  );
}
