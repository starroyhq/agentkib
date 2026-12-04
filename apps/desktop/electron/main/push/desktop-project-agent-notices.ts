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

type Kind = "lead-unreachable" | "todo";
type Notice = { key: string; sessionId: string; kind: Kind; todoCount?: number; posted?: true };
type Options = {
  platform: Pick<ReturnType<typeof createDesktopNotificationPlatform>, "show" | "dismiss">;
  canDeliver(kind: Kind): boolean;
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
  #stopped = false;
  #timer?: ReturnType<typeof setTimeout>;
  #post = new Set<string>();

  constructor(private readonly options: Options) {}

  update(sessions: readonly HomeSession[] | undefined): void {
    this.#fresh = sessions !== undefined;
    if (!sessions || this.#stopped) return;
    this.#sessions = new Map(sessions.map((session) => [session.id, session]));
    for (const [key, notice] of this.#notices) {
      const session = this.#sessions.get(notice.sessionId);
      if (
        (notice.kind === "lead-unreachable" && !leadReportWait(session)) ||
        (notice.kind === "todo" && (!session || session.archived || session.remote))
      ) {
        this.#notices.delete(key);
        void this.options.platform.dismiss(key).catch(() => undefined);
      }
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
    const todoCount = prior?.posted ? 1 : (prior?.todoCount ?? 0) + 1;
    this.#notices.set(key, { key, sessionId, kind: "todo", todoCount });
    queueMicrotask(() => this.refresh());
  }

  refresh(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const now = (this.options.now ?? Date.now)();
    let next = Infinity;
    if (!this.#fresh || this.#stopped) return;
    for (const notice of this.#notices.values()) {
      if (notice.posted || this.#post.has(notice.key)) continue;
      const session = this.#sessions.get(notice.sessionId);
      const wait = leadReportWait(session);
      const due =
        notice.kind === "lead-unreachable"
          ? (wait?.since ?? Infinity) + LEAD_REPORT_TIMEOUT_MS
          : now;
      if (due > now) {
        next = Math.min(next, due);
        continue;
      }
      if (!session || !this.#canShow(notice)) {
        next = Math.min(next, now + 15_000);
        continue;
      }
      const locale = this.options.locale();
      const copy = projectAgentNoticeCopy[locale];
      const body =
        wait && notice.kind === "lead-unreachable"
          ? `${copy.lead} · ${leadReportCopy[locale](wait.count)}`
          : copy.todo(notice.todoCount ?? 1);
      this.#post.add(notice.key);
      void this.options.platform
        .show(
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
          () => this.#canShow(notice),
        )
        .then((posted) => {
          if (!posted) return;
          if (this.#notices.get(notice.key) !== notice || this.#stopped)
            void this.options.platform.dismiss(notice.key).catch(() => undefined);
          else notice.posted = true;
        })
        .catch(() => undefined)
        .finally(() => {
          this.#post.delete(notice.key);
          const current = this.#notices.get(notice.key);
          if (this.#stopped || !current) return;
          if (current !== notice) this.refresh();
          else if (!notice.posted) this.#timer ??= setTimeout(() => this.refresh(), 15_000).unref();
        });
    }
    this.#timer = Number.isFinite(next)
      ? setTimeout(() => this.refresh(), Math.min(next - now, 2_147_483_647)).unref()
      : undefined;
  }

  #canShow(notice: Notice): boolean {
    const session = this.#sessions.get(notice.sessionId);
    if (notice.kind === "lead-unreachable") {
      const wait = leadReportWait(session);
      if (!wait || (this.options.now ?? Date.now)() < wait.since + LEAD_REPORT_TIMEOUT_MS)
        return false;
    }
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
      !this.options.isViewing(session.id)
    );
  }

  stop(): void {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#notices.clear();
  }
}
