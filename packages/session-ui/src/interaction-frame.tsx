import type { KeyboardEvent, ReactNode } from "react";
import type { InteractionCardCopy, InteractionIcon } from "./interaction-model";
import type { InteractionNotice } from "./interaction-card";
import type { InteractionOutcome } from "./interaction-outcomes";

type IconName =
  | InteractionIcon
  | "question"
  | "x"
  | "left"
  | "right"
  | "up"
  | "arrow"
  | "check"
  | "info"
  | "lock"
  | "terminal"
  | "alert"
  | "retry"
  | "pencil"
  | "eye"
  | "eye-off"
  | "box"
  | "box-check";

// Lucide outlines, inlined because this package carries no icon dependency.
const ICONS: Record<IconName, ReactNode> = {
  command: (
    <>
      <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
      <path d="M12 8v4" />
      <path d="M12 16h.01" />
    </>
  ),
  files: (
    <>
      <path d="M12.5 22H18a2 2 0 0 0 2-2V7l-5-5H6a2 2 0 0 0-2 2v9.5" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <path d="M13.378 15.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z" />
    </>
  ),
  network: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
      <path d="M2 12h20" />
    </>
  ),
  permissions: (
    <>
      <path d="M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z" />
      <circle cx="16.5" cy="7.5" r=".5" fill="currentColor" />
    </>
  ),
  tool: (
    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
  ),
  unknown: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </>
  ),
  question: <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />,
  x: (
    <>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </>
  ),
  left: <path d="m15 18-6-6 6-6" />,
  right: <path d="m9 18 6-6-6-6" />,
  up: <path d="m18 15-6-6-6 6" />,
  arrow: (
    <>
      <path d="M5 12h14" />
      <path d="m12 5 7 7-7 7" />
    </>
  ),
  check: <path d="M20 6 9 17l-5-5" />,
  info: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 16v-4" />
      <path d="M12 8h.01" />
    </>
  ),
  lock: (
    <>
      <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </>
  ),
  terminal: (
    <>
      <path d="m4 17 6-6-6-6" />
      <path d="M12 19h8" />
    </>
  ),
  alert: (
    <>
      <circle cx="12" cy="12" r="10" />
      <path d="M12 8v4" />
      <path d="M12 16h.01" />
    </>
  ),
  retry: (
    <>
      <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
    </>
  ),
  pencil: (
    <>
      <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" />
      <path d="m15 5 4 4" />
    </>
  ),
  eye: (
    <>
      <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  "eye-off": (
    <>
      <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" />
      <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
      <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
      <path d="m2 2 20 20" />
    </>
  ),
  box: <rect width="18" height="18" x="3" y="3" rx="2" />,
  "box-check": (
    <>
      <rect width="18" height="18" x="3" y="3" rx="2" />
      <path d="m9 12 2 2 4-4" />
    </>
  ),
};

export function Icon({ name, className = "size-4" }: { name: IconName; className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`shrink-0 ${className}`}
    >
      {ICONS[name]}
    </svg>
  );
}

export const spinner =
  "size-3.5 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent motion-reduce:animate-none";
export const ghostIcon =
  "inline-grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40";

export function resolveInteractionStaleLabel(
  stale: string | undefined,
  notice: InteractionNotice | undefined,
  outcome: InteractionOutcome | undefined,
  terminalOwned: boolean | undefined,
  t: InteractionCardCopy,
): string | undefined {
  if (stale === "expired") return t.requestExpired;
  if (stale === "handled-elsewhere") return t.handledElsewhere;
  if (typeof stale === "string" && stale) return stale;
  if (!terminalOwned && notice?.tone === "done") return notice.text;
  if (!terminalOwned && outcome === "accepted") return t.handled;
  return undefined;
}

export function StalePill({ text }: { text: string }) {
  return (
    <span
      role="status"
      data-interaction-stale=""
      className="shrink-0 rounded-full border border-border/70 bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
    >
      {text}
    </span>
  );
}

export function InlineFailure({
  text,
  icon = "retry",
  className = "",
}: {
  text: string;
  icon?: "retry" | "alert";
  className?: string;
}) {
  return (
    <span
      role="alert"
      data-interaction-failure=""
      className={`inline-flex shrink-0 items-center gap-1 self-center text-xs font-medium text-destructive-text ${className}`}
    >
      <Icon name={icon} className="size-3" />
      {text}
    </span>
  );
}

export function InlineOutcome({
  outcome,
  showChecking,
  t,
  className = "",
}: {
  outcome: "checking" | "unconfirmed";
  showChecking: boolean;
  t: InteractionCardCopy;
  className?: string;
}) {
  if (outcome === "checking") {
    if (!showChecking) return null;
    return (
      <span
        role="status"
        data-interaction-outcome="checking"
        className={`inline-flex shrink-0 items-center gap-1.5 self-center text-xs font-medium text-muted-foreground ${className}`}
      >
        <span aria-hidden="true" className={spinner} />
        {t.uncertain}
      </span>
    );
  }
  return (
    <span
      role="status"
      data-interaction-outcome="unconfirmed"
      className={`inline-flex shrink-0 items-center gap-1.5 self-center text-xs font-medium text-amber-700 dark:text-amber-300 ${className}`}
    >
      <span
        aria-hidden="true"
        className="inline-block size-1.5 shrink-0 rounded-full bg-amber-500"
      />
      {t.outcomeUnconfirmed}
    </span>
  );
}
export function NoticeLine({ notice }: { notice: InteractionNotice }) {
  const danger = notice.tone === "danger";
  const terminal = notice.tone === "terminal";
  const toneClass = danger
    ? "border border-destructive/20 bg-destructive/10 text-destructive-text"
    : terminal
      ? "border border-amber-500/25 bg-amber-500/[0.07] text-amber-800 dark:text-amber-300"
      : "border border-border/60 bg-foreground/[0.03] text-muted-foreground";
  return (
    <p
      role={danger ? "alert" : "status"}
      className={`flex items-start gap-2 rounded-xl px-3 py-2 text-xs leading-5 ${toneClass}`}
    >
      {notice.tone === "pending" ? (
        <span aria-hidden="true" className={`${spinner} mt-0.5`} />
      ) : (
        <Icon
          className="mt-0.5 size-3.5"
          name={
            notice.tone === "done"
              ? "check"
              : notice.tone === "lock"
                ? "lock"
                : terminal
                  ? "terminal"
                  : danger
                    ? "alert"
                    : "info"
          }
        />
      )}
      <span className="min-w-0 break-words">{notice.text}</span>
    </p>
  );
}

export function TerminalHandoverBar({
  notice,
  action,
}: {
  notice?: InteractionNotice;
  action?: ReactNode;
}) {
  if (!notice && !action) return null;
  if (!notice) {
    return <div className="flex flex-wrap items-center justify-end gap-2 pt-0.5">{action}</div>;
  }
  return (
    <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/[0.07] px-3 py-2.5 text-xs leading-5 text-amber-800 dark:text-amber-300">
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <Icon name="terminal" className="mt-0.5 size-3.5 shrink-0" />
        <p role="status" className="min-w-0 break-words">
          {notice.text}
        </p>
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

export type FrameTone = "approval" | "active" | "done" | "terminal";

const frameIconClasses: Record<FrameTone, string> = {
  approval: "bg-amber-500/12 text-amber-600 dark:text-amber-400",
  active: "bg-[var(--primary-selected-bg,var(--accent))] text-accent-foreground",
  done: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-400",
  terminal: "bg-amber-500/12 text-amber-600 dark:text-amber-400",
};

export interface FrameProps {
  t: InteractionCardCopy;
  icon: IconName;
  label: string;
  heading: ReactNode;
  headingTone?: "title" | "kind";
  frameTone?: FrameTone;
  stale?: boolean;
  badge?: ReactNode;
  pager?: { index: number; count: number; go: (index: number) => void };
  onCollapse?: () => void;
  hidden: boolean;
  onKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
  questionVariant?: "session" | "embedded" | "history" | "answered";
  children: ReactNode;
}

export function Frame({
  t,
  icon,
  label,
  heading,
  headingTone = "title",
  frameTone,
  stale = false,
  badge,
  pager,
  onCollapse,
  hidden,
  onKeyDown,
  questionVariant,
  children,
}: FrameProps) {
  const tone: FrameTone = frameTone ?? (headingTone === "kind" ? "active" : "approval");
  const liveQuestion = questionVariant === "session" || questionVariant === "embedded";
  const embedded = questionVariant === "embedded";
  return (
    <section
      role="region"
      aria-label={label}
      hidden={hidden}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape" && onCollapse) {
          event.preventDefault();
          onCollapse();
          return;
        }
        onKeyDown?.(event);
      }}
      className={`@container w-full max-w-3xl shrink-0 self-center overflow-hidden border bg-card text-card-foreground focus-visible:outline-none ${
        questionVariant
          ? `${embedded || questionVariant === "answered" ? "rounded-xl shadow-none" : "rounded-2xl shadow-sm"} ${liveQuestion && !hidden ? "flex max-h-[min(60vh,520px)] flex-col" : ""}`
          : "rounded-2xl shadow-sm"
      } ${tone === "terminal" ? "border-amber-500/35" : "border-border/80"}`}
    >
      {questionVariant !== "answered" && (
        <header
          className={`flex shrink-0 items-center gap-2.5 ${
            questionVariant
              ? embedded
                ? "px-3.5 pt-3"
                : "px-4 pt-3.5"
              : "border-b border-border/60 bg-foreground/[0.025] px-4 py-2.5"
          }`}
        >
          {!questionVariant && (
            <span
              className={`inline-grid size-6 shrink-0 place-items-center rounded-lg ${
                stale ? "bg-muted text-muted-foreground" : frameIconClasses[tone]
              }`}
            >
              <Icon name={icon} className="size-3.5" />
            </span>
          )}
          <div
            className={`min-w-0 flex-1 break-words ${
              headingTone === "kind"
                ? "text-xs font-medium text-muted-foreground"
                : stale
                  ? "text-[14.5px] font-semibold leading-6 text-muted-foreground"
                  : "text-[14.5px] font-semibold leading-6 text-foreground"
            }`}
          >
            {heading}
          </div>
          {badge}
          {pager && pager.count > 1 && (
            <div className="flex shrink-0 items-center text-xs tabular-nums text-muted-foreground">
              <button
                type="button"
                className={ghostIcon}
                aria-label={t.previous}
                disabled={pager.index === 0}
                onClick={() => pager.go(pager.index - 1)}
              >
                <Icon name="left" />
              </button>
              <span>
                {pager.index + 1}/{pager.count}
              </span>
              <button
                type="button"
                className={ghostIcon}
                aria-label={t.next}
                disabled={pager.index === pager.count - 1}
                onClick={() => pager.go(pager.index + 1)}
              >
                <Icon name="right" />
              </button>
            </div>
          )}
          {onCollapse && (
            <button
              type="button"
              className={ghostIcon}
              aria-label={t.collapse}
              onClick={onCollapse}
            >
              <Icon name="x" className={questionVariant ? "size-3.5" : undefined} />
            </button>
          )}
        </header>
      )}
      <div
        className={
          liveQuestion
            ? `flex min-h-0 flex-col gap-2.5 ${embedded ? "px-3.5 pb-3 pt-2" : "px-4 pb-3 pt-2.5"}`
            : questionVariant === "answered"
              ? "px-3.5 py-2.5"
              : "space-y-3.5 px-4 py-3.5"
        }
      >
        {children}
      </div>
    </section>
  );
}
