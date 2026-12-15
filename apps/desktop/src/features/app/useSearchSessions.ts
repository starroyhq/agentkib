import { useI18n } from "@/core/useI18n";
import type { WorkspaceSummary } from "@/core/types";
import { useOptionalQueryClient } from "@/features/home/home-query";
import { useWorkspaceSessionLists } from "@/features/sessions/useWorkspaceSessionLists";

export function useSearchSessions(workspaces: WorkspaceSummary[], enabled: boolean) {
  const { localizeMessage } = useI18n();
  const client = useOptionalQueryClient();
  const ids = enabled ? [...new Set(workspaces.map(({ id }) => id))].sort() : [];
  const { lists: queries, records } = useWorkspaceSessionLists(client, ids);
  return {
    sessions: records,
    errors: Object.fromEntries(
      queries.flatMap((query, index) =>
        query.error ? [[ids[index], localizeMessage(query.error)]] : [],
      ),
    ),
    loading: queries.some((query) => query.isFetching || query.isPending),
    retry: async () => {
      await Promise.all(
        queries
          .filter((query) => query.isError)
          .map((query) => query.refetch({ cancelRefetch: false })),
      );
    },
  };
}
