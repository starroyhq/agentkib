import { useQuery } from "@tanstack/react-query";
import type {
  ProviderPolicyReply,
  ProviderPolicyRequest,
  ProviderPolicyRow,
} from "@agentkib/runtime-protocol";
import { desktopApi } from "@/core/desktop";
import { queryDefaults, useOptionalQueryClient } from "@/features/home/home-query";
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

export function useAgentProviderPolicy() {
  const cache = useOptionalQueryClient();
  const api = desktopApi().home;
  const { data } = useQuery(
    {
      ...queryDefaults,
      enabled: typeof api?.providerPolicy === "function",
      queryKey: policyKey,
      queryFn: async () => (await api.providerPolicy({ action: "status" })).providers,
      staleTime: 0,
    },
    cache,
  );
  if (!data) return;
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
    return response;
  });
}
