import { Check, ChevronRight, Copy } from "lucide-react";
import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { useSessionPlatform } from "../../session-platform";

/**
 * The session operations dialog's layout: a titled group whose rows share one bordered card, as
 * the settings pages lay theirs out, at a dialog's scale. Every section of the dialog uses it, so
 * they read as one surface.
 */
export function OperationGroup({
  title,
  children,
  className,
  cardClassName,
  headerAction,
}: {
  title: string;
  children: ReactNode;
  className?: string;
  cardClassName?: string;
  headerAction?: ReactNode;
}) {
  const { mergeClassNames } = useSessionPlatform().components;
  return (
    <section
      data-operation-group=""
      className={mergeClassNames("grid gap-2", className)}
      aria-label={title}
    >
      <div className="flex items-center justify-between gap-2 px-0.5">
        <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
        {headerAction}
      </div>
      <div
        data-operation-card=""
        className={mergeClassNames(
          "overflow-hidden rounded-xl border border-border/75 bg-card [&>*:last-child]:border-b-0",
          cardClassName,
        )}
      >
        {children}
      </div>
    </section>
  );
}

/** One row of a group: what it is at the start, its control at the end. */
export function OperationRow({ className, ...props }: ComponentProps<"div">) {
  const { mergeClassNames } = useSessionPlatform().components;
  return (
    <div
      data-operation-row=""
      className={mergeClassNames(
        "flex min-h-14 items-center gap-4 border-b border-border/60 px-4 py-3 transition-colors hover:bg-muted/35",
        className,
      )}
      {...props}
    />
  );
}

/** A row's words: its name, and under it what there is to know about it. */
export function OperationCopy({
  title,
  children,
  className,
}: {
  title?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  const { mergeClassNames } = useSessionPlatform().components;
  return (
    <div className={mergeClassNames("grid min-w-0 flex-1 gap-0.5 overflow-hidden", className)}>
      {title && <p className="min-w-0 truncate">{title}</p>}
      {children && (
        <div className="min-w-0 text-xs leading-5 text-muted-foreground">{children}</div>
      )}
    </div>
  );
}

/** A part that stays folded until asked for: a row that opens what is under it. */
export function OperationDisclosure({
  title,
  defaultOpen = false,
  onOpenChange,
  children,
  className,
}: {
  title: ReactNode;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
  className?: string;
}) {
  const { collapsible, Disclosure, DisclosureSummary, mergeClassNames } =
    useSessionPlatform().components;
  if (!collapsible) {
    const Details = Disclosure ?? "details";
    const Summary = DisclosureSummary ?? "summary";
    return (
      <Details
        open={defaultOpen || undefined}
        onToggle={
          onOpenChange
            ? (event) => onOpenChange((event.currentTarget as HTMLDetailsElement).open)
            : undefined
        }
        className={mergeClassNames("group", className)}
      >
        <Summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 px-4 py-2.5 text-sm outline-none hover:bg-muted/50 focus-visible:bg-muted/50 [&::-webkit-details-marker]:hidden">
          <ChevronRight
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
          />
          {title}
        </Summary>
        <div
          data-operation-disclosure-body=""
          className="grid gap-4 border-t border-border/60 px-4 py-3"
        >
          {children}
        </div>
      </Details>
    );
  }
  const { Collapsible, CollapsibleTrigger, CollapsibleContent } = collapsible;
  return (
    <Collapsible defaultOpen={defaultOpen} onOpenChange={onOpenChange} className={className}>
      <CollapsibleTrigger className="group flex min-h-11 w-full cursor-pointer items-center gap-2 px-4 py-2.5 text-left text-sm outline-none hover:bg-muted/50 focus-visible:bg-muted/50">
        <ChevronRight
          aria-hidden="true"
          className="size-4 shrink-0 text-muted-foreground transition-transform group-aria-expanded:rotate-90"
        />
        {title}
      </CollapsibleTrigger>
      <CollapsibleContent
        data-operation-disclosure-body=""
        className="grid gap-4 border-t border-border/60 px-4 py-3"
      >
        {children}
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * A line to copy, such as a directory or a command: cut short to fit, whole in its tooltip, with
 * the button that copies it.
 */
export function CopyField({
  value,
  label,
  copiedLabel,
}: {
  value: string;
  label: string;
  copiedLabel: string;
}) {
  const { Button } = useSessionPlatform().components;
  const [copied, setCopied] = useState(false);
  const canCopy =
    typeof navigator !== "undefined" && typeof navigator.clipboard?.writeText === "function";
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <div className="flex min-w-0 items-center gap-1 rounded-lg border border-border/70 bg-muted/40 py-1 pr-1 pl-3">
      <code className="min-w-0 flex-1 select-text truncate font-mono text-xs" title={value}>
        {value}
      </code>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        disabled={!canCopy}
        aria-label={copied ? copiedLabel : label}
        title={canCopy ? (copied ? copiedLabel : label) : undefined}
        onClick={() => {
          if (!canCopy) return;
          void Promise.resolve()
            .then(() => navigator.clipboard.writeText(value))
            .then(
              () => setCopied(true),
              () => undefined,
            );
        }}
      >
        {copied ? <Check className="text-emerald-600" /> : <Copy />}
      </Button>
    </div>
  );
}

/** A finger needs the taller target; a mouse keeps the app's compact buttons. */
export const TOUCH_TARGET = "pointer-coarse:min-h-11";
