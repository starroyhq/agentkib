import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { createDesktopConversationClient } from "@/core/conversation-bridge";
import { queryDefaults, useOptionalQueryClient } from "@/core/query-client";

export const desktopNewSessionAccessKey = ["desktop-new-session-access"] as const;

export function useDesktopNewSessionAccess(enabled = true) {
  const [localClient] = useState(createDesktopConversationClient);
  const cache = useOptionalQueryClient();
  const query = useQuery(
    {
      ...queryDefaults,
      queryKey: desktopNewSessionAccessKey,
      enabled,
      queryFn: async ({ signal }) => ({
        client: localClient,
        access: await localClient.access(signal),
      }),
    },
    cache,
  );
  return {
    client: query.data?.client ?? localClient,
    access: query.isError ? null : query.data?.access,
  };
}
