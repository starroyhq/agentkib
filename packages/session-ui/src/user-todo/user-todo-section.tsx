import type { UserTodoEntry, UserTodoHistoryPage } from "@agentkib/web-client";
import { useEffect, useState } from "react";
import { UserTodoCard } from "./user-todo-card";
import { userTodoCopy } from "./user-todo-copy";
import { useUserTodos } from "./use-user-todos";

type Source = { id: string; title?: string };
type Workspace = { id: string; name: string };
type Navigation = {
  locale: string;
  sessions?: readonly Source[];
  onNavigate?: (id: string) => void;
};

function priority(todo: UserTodoEntry) {
  if (todo.deferred) return 2;
  return todo.urgency === "blocking" ? 0 : 1;
}

export function compareUserTodos(a: UserTodoEntry, b: UserTodoEntry) {
  return priority(a) - priority(b) || b.updatedAt.localeCompare(a.updatedAt);
}

function Cards({
  entries,
  locale,
  sessions,
  onNavigate,
  compact,
  onConflict,
}: Navigation & {
  entries: readonly UserTodoEntry[];
  compact?: boolean;
  onConflict?: () => void;
}) {
  const todos = useUserTodos();
  if (!todos) return null;
  return (
    <div className="grid gap-2">
      {entries.map((todo, index) => {
        const { sessionId, turnId } = todo.source;
        const source = sessions?.find(({ id }) => id === sessionId);
        const feedback = todos.feedback.get(todo.id);
        return (
          <UserTodoCard
            key={todo.id}
            todo={todo}
            locale={locale}
            defaultExpanded={
              index === 0 &&
              (compact ||
                todo.urgency === "blocking" ||
                todo.kind === "decision" ||
                todo.kind === "authorize")
            }
            sourceTitle={source?.title}
            onOpenSource={
              sessionId && onNavigate
                ? () => {
                    todos.navigateToSource({ sessionId, turnId });
                    onNavigate(sessionId);
                  }
                : undefined
            }
            canWrite={todos.canWrite}
            busy={todos.busy.has(todo.id) || feedback?.awaitingSnapshot}
            feedback={feedback?.status}
            onAction={(action) => {
              void todos.mutate(todo, action).then((result) => {
                if (result === "changed") onConflict?.();
              });
            }}
          />
        );
      })}
    </div>
  );
}

export function UserTodoList({
  sourceSessionId,
  compact,
  showEmpty,
  ...navigation
}: Navigation & { sourceSessionId?: string; compact?: boolean; showEmpty?: boolean }) {
  const summary = useUserTodos()?.summary;
  if (!summary) return null;
  const entries = summary.entries
    .filter(
      ({ source }) =>
        !sourceSessionId || (source.state === "active" && source.sessionId === sourceSessionId),
    )
    .sort(compareUserTodos);
  if (!entries.length) {
    return showEmpty ? (
      <p className="px-1 py-2 text-sm text-muted-foreground">
        {userTodoCopy(navigation.locale).empty}
      </p>
    ) : null;
  }
  return <Cards entries={entries} compact={compact} {...navigation} />;
}

const archiveButton =
  "rounded-md px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring";

export function UserTodoHome({
  workspaces,
  ...navigation
}: Navigation & { workspaces: readonly Workspace[] }) {
  const summary = useUserTodos()?.summary;
  const [archive, setArchive] = useState(false);
  const copy = userTodoCopy(navigation.locale);
  if (!summary || (!summary.entries.length && !workspaces.length)) return null;
  return (
    <section
      aria-label={copy.groupTitle}
      className="min-w-0 space-y-2 rounded-xl border bg-card p-3"
    >
      <div className="flex min-w-0 items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">
          {copy.groupTitle}
          {summary.count > 0 && (
            <span className="ml-2 text-xs tabular-nums text-muted-foreground">{summary.count}</span>
          )}
        </h2>
        {!!workspaces.length && (
          <button
            type="button"
            className={archiveButton}
            aria-pressed={archive}
            onClick={() => setArchive(!archive)}
          >
            {copy.archive}
          </button>
        )}
      </div>
      {archive && workspaces.length ? (
        <UserTodoArchive workspaces={workspaces} {...navigation} />
      ) : (
        <UserTodoList showEmpty {...navigation} />
      )}
    </section>
  );
}

function UserTodoArchive({
  workspaces,
  ...navigation
}: Navigation & { workspaces: readonly Workspace[] }) {
  const [selected, setSelected] = useState("");
  const workspaceId = workspaces.find(({ id }) => id === selected)?.id ?? workspaces[0]!.id;
  const copy = userTodoCopy(navigation.locale);
  return (
    <>
      {workspaces.length > 1 && (
        <select
          aria-label={copy.workspace}
          className="max-w-full rounded-md border bg-background px-2 py-1 text-sm"
          value={workspaceId}
          onChange={(event) => setSelected(event.currentTarget.value)}
        >
          {workspaces.map(({ id, name }) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      )}
      <ArchivePage key={workspaceId} workspaceId={workspaceId} {...navigation} />
    </>
  );
}

function ArchivePage({ workspaceId, ...navigation }: Navigation & { workspaceId: string }) {
  const todos = useUserTodos();
  const copy = userTodoCopy(navigation.locale);
  const history = todos?.history;
  const reconcileArchive = todos?.reconcileArchive;
  const summary = todos?.summary;
  const [page, setPage] = useState<UserTodoHistoryPage>();
  const [request, setRequest] = useState<{ cursor?: string }>({});
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!history) return;
    const requestAbort = new AbortController();
    setFailed(false);
    setLoading(true);
    void history(workspaceId, request.cursor, requestAbort.signal).then(
      (value) => {
        if (requestAbort.signal.aborted) return;
        reconcileArchive?.(value.entries);
        setPage((previous) => ({
          ...value,
          entries:
            request.cursor && previous ? [...previous.entries, ...value.entries] : value.entries,
        }));
        setLoading(false);
      },
      () => {
        if (requestAbort.signal.aborted) return;
        setFailed(true);
        setLoading(false);
      },
    );
    return () => requestAbort.abort();
  }, [workspaceId, request, refresh, history, reconcileArchive]);
  if (!todos || !summary) return null;
  const open = new Set(summary.entries.map(({ id }) => id));
  const entries = page?.entries.filter(({ id }) => !open.has(id)) ?? [];
  return (
    <div className="space-y-2" aria-busy={loading}>
      <Cards entries={entries} onConflict={() => setRequest({})} {...navigation} />
      {!loading && !failed && !entries.length && (
        <p className="px-1 py-2 text-sm text-muted-foreground">{copy.empty}</p>
      )}
      {failed && (
        <div className="flex items-center gap-2 text-sm text-destructive-text" role="status">
          {copy.loadFailed}
          <button type="button" className={archiveButton} onClick={() => setRefresh(refresh + 1)}>
            {copy.retry}
          </button>
        </div>
      )}
      {page?.nextCursor && !failed && (
        <button
          type="button"
          className={archiveButton}
          disabled={loading}
          onClick={() => setRequest({ cursor: page.nextCursor })}
        >
          {copy.more}
        </button>
      )}
    </div>
  );
}
