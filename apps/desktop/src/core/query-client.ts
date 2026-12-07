import { useContext } from "react";
import { QueryClient, QueryClientContext } from "@tanstack/react-query";

export const queryDefaults = {
  retry: false,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  // Desktop queries use Electron IPC, which must keep running while the
  // browser-style online manager reports an offline state.
  networkMode: "always" as const,
  staleTime: 30_000,
};

const fallbackQueryClient = new QueryClient({
  defaultOptions: { queries: { ...queryDefaults } },
});

export function useOptionalQueryClient() {
  return useContext(QueryClientContext) ?? fallbackQueryClient;
}
