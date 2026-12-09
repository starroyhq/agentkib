import type { ApprovalDockItem } from "./interaction-card";
import { resolveInteractionStaleLabel, StalePill } from "./interaction-frame";
import {
  interactionCardCopy,
  type ApprovalChoice,
  type InteractionLocale,
} from "./interaction-model";

/** How many lines of a command or a file list the compact card shows. */
const BLOCK_LINES = 1;

const focusRing =
  "outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-0";

export interface CompactApprovalProps {
  locale: InteractionLocale;
  /** The request as the session view's card shows it (`sessionInteractionItems`). */
  item: ApprovalDockItem;
  busy: boolean;
  /** Why the host refused the last decision sent from this card. */
  failure?: string;
  /** Resolves to `true` once the host accepted the decision. */
  onChoose: (choice: ApprovalChoice) => unknown;
  /** Opens the session, where the full card offers every option. */
  onMore: () => void;
}

/**
 * The approval card made small for the menu bar: what the Agent asks, the command or files, and
 * the one-click answers "allow once" and "deny". Every other option, a form or a question is
 * answered on the full card, which "More options" opens in the session.
 */
export function CompactApprovalCard({
  locale,
  item,
  busy,
  failure,
  onChoose,
  onMore,
}: CompactApprovalProps) {
  const t = interactionCardCopy(locale);
  const { model, notice } = item;
  const staleLabel = resolveInteractionStaleLabel(
    item.stale,
    item.notice,
    item.outcome,
    item.terminalOwned,
    t,
  );
  const allow = model.choices.find((choice) => choice.quick === "allow");
  // Some requests can only be denied by stopping the turn; the card then offers that.
  const deny =
    model.choices.find((choice) => choice.quick === "deny") ??
    model.choices.find((choice) => choice.quick === "stop");
  const lines = model.block?.lines ?? [];
  const shown = lines.slice(0, BLOCK_LINES);
  const hasBody = shown.length > 0 || Boolean(model.message) || Boolean(notice && !allow && !deny);
  const disabled = !item.enabled || busy || Boolean(staleLabel) || Boolean(item.outcome);
  const showFailure = Boolean(failure) && !staleLabel && !item.outcome;
  return (
    <div
      className="grid gap-2"
      aria-busy={busy || undefined}
      data-stale={staleLabel ? "" : undefined}
    >
      {!hasBody && (
        <p className="truncate text-xs font-medium text-muted-foreground">{model.title}</p>
      )}
      {shown.length > 0 && (
        <div
          aria-label={model.block?.label}
          className="flex min-w-0 items-center gap-1.5 rounded-lg bg-muted/70 px-2.5 py-1.5 font-mono text-xs leading-4.5"
        >
          <p className="min-w-0 flex-1 truncate">{shown[0]}</p>
          {lines.length > shown.length && (
            <span className="shrink-0 font-sans text-[11px] text-muted-foreground">
              {model.icon === "files"
                ? t.moreFiles.replace("{count}", String(lines.length - shown.length))
                : "…"}
            </span>
          )}
        </div>
      )}
      {model.message && (
        <p className="line-clamp-2 whitespace-pre-wrap break-words text-xs leading-4.5 text-muted-foreground">
          {model.message}
        </p>
      )}
      {staleLabel && (
        <div className="flex items-center">
          <StalePill text={staleLabel} />
        </div>
      )}
      {!staleLabel && notice && !allow && !deny && (
        <p role="status" className="text-xs leading-4.5 text-muted-foreground">
          {notice.text}
        </p>
      )}
      {showFailure && (
        <p role="alert" className="text-xs leading-4.5 text-destructive-text">
          {failure}
        </p>
      )}
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          className={`mr-auto rounded-md px-1 font-medium text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline ${focusRing}`}
          onClick={onMore}
        >
          <span className="text-xs">{t.moreOptions}</span>
        </button>
        {deny && (
          <button
            type="button"
            disabled={disabled || deny.disabled}
            tabIndex={staleLabel ? -1 : undefined}
            className={`inline-flex h-7 items-center rounded-full border border-border bg-background px-3 font-medium transition-colors hover:bg-muted disabled:text-muted-foreground disabled:hover:bg-background ${focusRing}`}
            onClick={() => {
              if (!disabled && !deny.disabled) void onChoose(deny);
            }}
          >
            <span className="text-xs">{deny.label}</span>
          </button>
        )}
        {allow && (
          <button
            type="button"
            disabled={disabled || allow.disabled}
            tabIndex={staleLabel ? -1 : undefined}
            className={`inline-flex h-7 items-center rounded-full bg-primary px-3 font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:bg-muted disabled:text-muted-foreground ${focusRing}`}
            onClick={() => {
              if (!disabled && !allow.disabled) void onChoose(allow);
            }}
          >
            <span className="text-xs">{allow.label}</span>
          </button>
        )}
      </div>
    </div>
  );
}
