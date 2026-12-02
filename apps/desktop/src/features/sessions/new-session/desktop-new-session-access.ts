import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { createDesktopConversationClient } from "@/core/conversation-bridge";
import { queryDefaults, useOptionalQueryClient } from "@/features/home/home-query";

export function useDesktopNewSessionAccess(enabled = true) {
  const [localClient] = useState(createDesktopConversationClient);
  const cache = useOptionalQueryClient();
  const query = useQuery(
    {
      ...queryDefaults,
      queryKey: ["desktop-new-session-access"],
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
