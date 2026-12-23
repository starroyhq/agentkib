import type { InteractionLocale as Locale } from "../../interaction-model";
import type { ConversationSessionSummary } from "@agentkib/web-client";

type DisplayTitle = (title: string | null | undefined, untitled: string) => string;

export function controllerDisplayFields({
  current,
  sessions,
  locale,
  desktop,
  untitled,
  unknown,
  displaySessionTitle,
}: {
  current?: ConversationSessionSummary;
  sessions: readonly ConversationSessionSummary[];
  locale: Locale;
  desktop: boolean;
  untitled: string;
  unknown: string;
  displaySessionTitle: DisplayTitle;
}) {
  const currentTitle = displaySessionTitle(current?.title, untitled);
  const formatCatalogTime = (value?: string | null) =>
    value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString(locale) : unknown;
  const sourceTitle = (id: string) => {
    const source = sessions.find((session) => session.id === id);
    return source ? displaySessionTitle(source.title, untitled) : desktop ? id : undefined;
  };
  return { currentTitle, formatCatalogTime, sourceTitle };
}
