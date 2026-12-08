import { isSessionVisible, type HomeSession } from "@agentkib/session-catalog";
import type { ProjectAgentUrgentTodo } from "@agentkib/runtime-protocol";
import type { createDesktopNotificationPlatform } from "./desktop-notification-platform";
import {
  LEAD_REPORT_TIMEOUT_MS,
  leadReportCopy,
  leadReportWait,
  projectAgentNoticeCopy,
} from "./lead-report-wait";
import { notificationTitle } from "./notification-title";
import { notificationSessionIds } from "./notification-sessions";

type Kind = "lead-unreachable" | "todo";
type Notice = { key: string; sessionId: string; posted?: true } & (
  | { kind: "lead-unreachable" }
  | { kind: "todo"; todoIds: string[] }
);
type Options = {
  platform: Pick<ReturnType<typeof createDesktopNotificationPlatform>, "show" | "dismiss">;
  canDeliver(kind: Kind): boolean;
  openBlockingTodos(
    leadSessionId: string,
    workspaceId: string,
    ids: readonly string[],
  ): Promise<ReadonlySet<string> | undefined>;
  isViewing(id: string): boolean;
  silent(): boolean;
  locale(): keyof typeof projectAgentNoticeCopy;
  now?: () => number;
};

/** The two local alert sources have independent identifiers even for the same conversation. */
export class DesktopProjectAgentNotices {
  #sessions = new Map<string, HomeSession>();
  #notices = new Map<string, Notice>();
  #todoSeen = new Set<string>();
  #fresh = false;
  #catalogRevision = 0;
  #stopped = false;
  #timer?: ReturnType<typeof setTimeout>;
  #post = new Set<string>();
  readonly #startedAt: number;

  constructor(private readonly options: Options) {
    this.#startedAt = (options.now ?? Date.now)();
  }

  update(sessions: readonly HomeSession[] | undefined): void {
    this.#fresh = sessions !== undefined;
    if (!sessions || this.#stopped) return;
    const previous = this.#sessions;
    this.#sessions = new Map(sessions.map((session) => [session.id, session]));
    this.#catalogRevision++;
    for (const notice of this.#notices.values()) {
      const session = this.#session(notice.sessionId);
      if (
        (notice.kind === "lead-unreachable" && !leadReportWait(session)) ||
        (notice.kind === "todo" &&
          (session
            ? session.archived || session.remote
            : this.#session(notice.sessionId, previous)))
      )
        this.#drop(notice);
    }
    for (const session of this.#sessions.values()) {
      if (!leadReportWait(session)) continue;
      const key = `lead-unreachable:${session.id}`;
      if (!this.#notices.has(key))
        this.#notices.set(key, { key, sessionId: session.id, kind: "lead-unreachable" });
    }
    this.refresh();
  }

  urgentTodo({ sessionId, todoId }: ProjectAgentUrgentTodo): void {
    if (this.#stopped) return;
    const key = `todo:${sessionId}`;
    if (this.#todoSeen.has(todoId)) return;
    // Keep a bounded history of notifications already admitted in this desktop process.
    if (this.#todoSeen.size >= 512) this.#todoSeen.delete(this.#todoSeen.values().next().value!);
    this.#todoSeen.add(todoId);
    const prior = this.#notices.get(key);
    const previousIds = prior?.kind === "todo" ? prior.todoIds : [];
    this.#notices.set(key, { key, sessionId, kind: "todo", todoIds: [...previousIds, todoId] });
    queueMicrotask(() => this.refresh());
  }

  refresh(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const now = (this.options.now ?? Date.now)();
    let next = Infinity;
    if (!this.#fresh || this.#stopped) return;
    for (const notice of this.#notices.values()) {
      if (this.#post.has(notice.key) || (notice.kind === "lead-unreachable" && notice.posted))
        continue;
      const session = this.#session(notice.sessionId);
      if (!session) continue;
      const due = notice.kind === "lead-unreachable" ? this.#leadReportDue(session) : now;
      if (due > now) {
        next = Math.min(next, due);
        continue;
      }
      if (!notice.posted && !this.#canShow(notice)) {
        next = Math.min(next, now + 15_000);
        continue;
      }
      this.#post.add(notice.key);
      const revision = this.#catalogRevision;
      void this.#deliver(notice, session)
        .catch(() => true)
        .then((retry) => {
          this.#post.delete(notice.key);
          const current = this.#notices.get(notice.key);
          if (this.#stopped || !current) return;
          if (current !== notice || (notice.kind === "todo" && revision !== this.#catalogRevision))
            this.refresh();
          else if (retry) this.#timer ??= setTimeout(() => this.refresh(), 15_000).unref();
        });
    }
    this.#timer = Number.isFinite(next)
      ? setTimeout(() => this.refresh(), Math.min(next - now, 2_147_483_647)).unref()
      : undefined;
  }

  #session(id: string, sessions = this.#sessions): HomeSession | undefined {
    return (
      sessions.get(id) ??
      [...sessions.values()].find((session) => notificationSessionIds(session).includes(id))
    );
  }

  #drop(notice: Notice): void {
    this.#notices.delete(notice.key);
    void this.options.platform.dismiss(notice.key).catch(() => undefined);
  }

  async #deliver(notice: Notice, session: HomeSession): Promise<boolean> {
    const locale = this.options.locale();
    const copy = projectAgentNoticeCopy[locale];
    let body: string;
    let valid: () => boolean | Promise<boolean> = () => this.#canShow(notice);
    if (notice.kind === "todo") {
      const workspace = session.workspace_id;
      if (!workspace) return false;
      const open = () =>
        this.options.openBlockingTodos(notice.sessionId, workspace, notice.todoIds);
      const current = () =>
        this.#fresh &&
        this.#notices.get(notice.key) === notice &&
        this.#session(notice.sessionId)?.workspace_id === workspace;
      const ids = await open();
      if (!current()) return false;
      if (!ids) return true;
      const remaining = notice.todoIds.filter((id) => ids.has(id));
      if (!remaining.length) {
        this.#drop(notice);
        return false;
      }
      if (notice.posted) {
        if (remaining.length !== notice.todoIds.length)
          void this.options.platform.dismiss(notice.key).catch(() => undefined);
        notice.todoIds = remaining;
        return false;
      }
      notice.todoIds = remaining;
      body = copy.todo(remaining.length);
      valid = async () => {
        if (!current() || !this.#canShow(notice)) return false;
        const latest = await open();
        return (
          !!latest && remaining.every((id) => latest.has(id)) && current() && this.#canShow(notice)
        );
      };
    } else {
      const wait = leadReportWait(session);
      if (!wait) return false;
      const prefix = wait.openElsewhere ? copy.leadOpenElsewhere : copy.lead;
      body = `${prefix} · ${leadReportCopy[locale](wait.count)}`;
    }
    const posted = await this.options.platform.show(
      {
        sessionId: session.id,
        notificationKey: notice.key,
        title:
          notice.kind === "todo" && session.workspaceName?.trim()
            ? session.workspaceName.trim()
            : notificationTitle(session),
        body,
        silent: this.options.silent(),
      },
      valid,
    );
    if (!posted) return true;
    if (this.#notices.get(notice.key) !== notice || this.#stopped)
      void this.options.platform.dismiss(notice.key).catch(() => undefined);
    else notice.posted = true;
    return false;
  }

  #leadReportDue(session: HomeSession | undefined): number {
    const wait = leadReportWait(session);
    return wait ? Math.max(wait.since, this.#startedAt) + LEAD_REPORT_TIMEOUT_MS : Infinity;
  }

  #canShow(notice: Notice): boolean {
    const session = this.#session(notice.sessionId);
    if (
      notice.kind === "lead-unreachable" &&
      (this.options.now ?? Date.now)() < this.#leadReportDue(session)
    )
      return false;
    return (
      this.#fresh &&
      !this.#stopped &&
      this.#notices.get(notice.key) === notice &&
      !!session &&
      !session.remote &&
      !session.archived &&
      session.availability === "readable" &&
      isSessionVisible(session) &&
      this.options.canDeliver(notice.kind) &&
      !notificationSessionIds(session).some(this.options.isViewing)
    );
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#notices.clear();
  }
}
