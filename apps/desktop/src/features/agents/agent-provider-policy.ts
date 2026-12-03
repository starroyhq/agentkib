import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type {
  ProviderPolicyReply,
  ProviderPolicyRequest,
  ProviderPolicyRow,
} from "@agentkib/runtime-protocol";
import { queryDefaults, useOptionalQueryClient } from "@/core/query-client";
import { desktopNewSessionAccessKey } from "@/features/sessions/new-session/desktop-new-session-access";
import type { AgentSwitchSettings, DisableConfirmation } from "./agent-switch-settings";

const policyKey = ["agents", "provider-policy"] as const;
type Change = Extract<ProviderPolicyRequest, { action: "change" }>;

export function bindAgentProviderPolicy(
  rows: ProviderPolicyRow[],
  change: (request: Change) => Promise<ProviderPolicyReply>,
): AgentSwitchSettings {
  return Object.fromEntries(
    rows.map((row) => {
      async function submit(request: Change): Promise<DisableConfirmation | void> {
        const response = await change(request);
        if (response.status === "stale") throw new Error("stale-agent-provider-policy");
        if (response.status !== "confirmation-required") return;
        const { impact } = response;
        return {
          objects: impact.objects,
          total: impact.total,
          confirm: () =>
            submit({
              ...request,
              expectedRevision: impact.revision,
              confirmationToken: impact.confirmationToken,
            }),
        };
      }
      return [
        row.agent,
        {
          enabled: row.enabled && !row.forcedOff,
          change:
            row.canChange && !row.forcedOff
              ? (enabled: boolean) =>
                  submit({
                    action: "change",
                    agent: row.agent,
                    enabled,
                    expectedRevision: row.revision,
                  })
              : undefined,
        },
      ];
    }),
  );
}

function useAgentProviderPolicyQuery(enabled: boolean) {
  const cache = useOptionalQueryClient();
  const api = globalThis.window?.agentkibDesktop?.home;
  const { data } = useQuery(
    {
      ...queryDefaults,
      enabled: enabled && typeof api?.providerPolicy === "function",
      queryKey: policyKey,
      queryFn: async () => (await api!.providerPolicy({ action: "status" })).providers,
      staleTime: 0,
    },
    cache,
  );
  return { api, cache, data };
}

export function useDisabledLocalSessionProviders(enabled = true) {
  const { data } = useAgentProviderPolicyQuery(enabled);
  return useMemo(
    () =>
      new Set<string>(data?.filter((row) => !row.enabled || row.forcedOff).map((row) => row.agent)),
    [data],
  );
}

export function useAgentProviderPolicy() {
  const { api, cache, data } = useAgentProviderPolicyQuery(true);
  if (!data || !api) return;
  return bindAgentProviderPolicy(data, async (request) => {
    const response = await api.providerPolicy(request);
    // An earlier status or another Agent's in-flight write can return an older row.
    await cache.cancelQueries({ queryKey: policyKey });
    cache.setQueryData<ProviderPolicyRow[]>(policyKey, (current) =>
      response.providers.map((row) => {
        const latest = current?.find((entry) => entry.agent === row.agent);
        return latest && latest.revision > row.revision ? latest : row;
      }),
    );
    if (response.status === "ok")
      void cache.invalidateQueries({ queryKey: desktopNewSessionAccessKey });
    return response;
  });
}
