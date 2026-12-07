import type { Ref } from "react";
import { ComposerLoadingPlaceholder } from "./composer-loading-placeholder";
import type { ComposerModelLocale } from "./composer-model-copy";
import { contextUsageCopyForSurface } from "./context-usage-copy";
import { ContextUsageIndicator, type ContextUsageHandle } from "./context-usage-indicator";
import { useSessionContextUsage, type ContextUsageSession } from "./session-context-usage";
import type { SessionSurface } from "./session-surface-copy";

export type SessionContextUsageGaugeProps = NonNullable<
  Parameters<typeof useSessionContextUsage>[1]
> & {
  usageRef?: Ref<ContextUsageHandle>;
};

export function SessionContextUsageGauge({
  session,
  surface,
  usageRef,
  initialReadPending,
  ...options
}: SessionContextUsageGaugeProps & {
  session: ContextUsageSession & { locale: ComposerModelLocale };
  surface: SessionSurface;
  initialReadPending?: boolean;
}) {
  const view = useSessionContextUsage(session, options);
  if (
    initialReadPending &&
    view.source &&
    view.source !== "unsupported" &&
    view.state === "unavailable" &&
    !view.usage?.available &&
    !view.usage?.reason &&
    view.capacity === undefined
  )
    return <ComposerLoadingPlaceholder control="usage" />;
  if (!view.visible) return null;
  const { locale } = session;
  const copy = contextUsageCopyForSurface(locale, surface);
  return (
    <ContextUsageIndicator
      scope={view.scope}
      locale={locale}
      view={view}
      copy={copy}
      title={copy.title}
      usageRef={usageRef}
    />
  );
}
