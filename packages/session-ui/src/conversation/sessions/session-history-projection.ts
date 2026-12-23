import {
  mergeLatestHistoryWarnings,
  mergeLatestPage,
  mergeNativeCoverage,
  mergeOpeningHistory,
  mergeOrderedPersistedHistory,
  oldestIncompleteHistoryTurn,
  retainHistoryForSource,
  type NativeCoverage,
  type HistoryReadAttempt,
} from "@agentkib/conversation-state";
import type { ConversationEventPage } from "@agentkib/web-client";
import {
  mergeRefreshedHistoryEvents,
  historyBeforeRefresh,
  recordRefreshedHistory,
} from "../../session-controller-history";

type HistoryPagination = NonNullable<NativeCoverage["historyPagination"]>;

export type HistoryPageState = {
  page?: ConversationEventPage;
  historyDetailTurnId?: string;
  historyPaginationReady: boolean;
};

export function historyPageState(
  page: ConversationEventPage | undefined,
  pagination: HistoryPagination | undefined,
): HistoryPageState {
  return {
    page,
    historyDetailTurnId: pagination && oldestIncompleteHistoryTurn(page, pagination),
    historyPaginationReady: pagination?.initialized === true,
  };
}

export function retainHistoryPageState(
  state: HistoryPageState,
  next: HistoryPageState,
): HistoryPageState {
  return state.page === next.page &&
    state.historyDetailTurnId === next.historyDetailTurnId &&
    state.historyPaginationReady === next.historyPaginationReady
    ? state
    : next;
}

export function projectRefreshedHistory(
  previous: ConversationEventPage | undefined,
  incoming: ConversationEventPage,
  attempt: HistoryReadAttempt,
  coverage: NativeCoverage,
  currentCoverage: NativeCoverage,
  preserveHistory: boolean,
  sameDelivery: boolean,
) {
  // A newer latest read owns the projection. Earlier-page reads only own their cursor.
  if ((coverage.historyPagination?.latestReadOrder ?? 0) > attempt.id) return previous;
  const fresh = historyBeforeRefresh(coverage, previous, incoming, sameDelivery, attempt);
  const result = mergeRefreshedHistoryPage(
    previous,
    fresh,
    coverage,
    preserveHistory,
    sameDelivery,
  );
  const cursor = recordRefreshedHistory(
    coverage,
    previous,
    result,
    fresh.page,
    attempt.id,
    sameDelivery,
  );
  return withHistoryCoverage(result, cursor, currentCoverage);
}

function mergeRefreshedHistoryPage(
  previous: ConversationEventPage | undefined,
  {
    page: history,
    changedSource,
    previousItems,
    direction,
  }: ReturnType<typeof historyBeforeRefresh>,
  coverage: NativeCoverage,
  preserveHistory: boolean,
  sameDelivery: boolean,
): ConversationEventPage {
  // Admission contention does not invalidate loaded history. A bounded latest
  // page can begin with a history-only tool result and lack overlap.
  const merged =
    preserveHistory || changedSource || coverage.preserveItemsOutsideCoverage
      ? {
          ...history,
          events: mergeOrderedPersistedHistory(
            previousItems,
            history.events,
            direction,
            coverage.preserveItemsOutsideCoverage,
          ),
          warnings: mergeLatestHistoryWarnings(previous?.warnings, history.warnings),
        }
      : mergeLatestPage(previous && { ...previous, events: previousItems }, history);
  // A read started before a native update must not replace its newer item
  // content or drop a reply appended while that read was pending.
  return {
    ...merged,
    events: mergeRefreshedHistoryEvents(merged.events, history.events, sameDelivery, coverage),
  };
}

function withHistoryCoverage(
  page: ConversationEventPage,
  nextCursor: ConversationEventPage["next_cursor"],
  coverage: NativeCoverage,
): ConversationEventPage {
  return {
    ...page,
    next_cursor: nextCursor,
    events: mergeNativeCoverage(page.events, coverage),
  };
}

export function projectOpeningHistoryPage(
  previous: ConversationEventPage | undefined,
  history: ConversationEventPage,
  nextCursor: ConversationEventPage["next_cursor"],
  coverage: NativeCoverage,
  pagination: HistoryPagination,
  {
    newerHistory,
    replacedSource,
    sameDelivery,
  }: {
    newerHistory: boolean;
    replacedSource: boolean;
    sameDelivery: boolean;
  },
): ConversationEventPage {
  return {
    ...(newerHistory && previous ? previous : history),
    next_cursor: nextCursor,
    events: mergeNativeCoverage(
      mergeOpeningHistory(
        replacedSource ? [] : retainHistoryForSource(previous?.events ?? [], pagination),
        history.events,
        !newerHistory && sameDelivery,
        coverage.preserveItemsOutsideCoverage,
      ),
      coverage,
    ),
  };
}
