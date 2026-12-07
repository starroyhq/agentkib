import {
  REMOTE_ERROR_CODES,
  RUNTIME_METHODS,
  type ProviderPolicyReply,
} from "@agentkib/runtime-protocol";
import type { ManagedAgent } from "@agentkib/web-client";

type DisabledProviders = Partial<Record<ManagedAgent, string>>;

export function disabledSessionProviderReader(options: {
  disabledSessionProviders?: DisabledProviders;
  historyRequest?: (method: string, params: unknown) => Promise<unknown>;
}) {
  let known = options.disabledSessionProviders;
  let latestRead = 0;
  return async () => {
    if (!options.historyRequest) return known;
    const read = ++latestRead;
    // Compatibility: Older runtimes have no provider policy request.
    return options
      .historyRequest(RUNTIME_METHODS.agentProviderPolicy, { action: "status" })
      .then((reply) => {
        const { providers } = reply as ProviderPolicyReply;
        const disabled: DisabledProviders = {};
        for (const row of providers)
          if (!row.enabled || row.forcedOff)
            disabled[row.agent] = REMOTE_ERROR_CODES.sessionUnavailable;
        const projection = { ...options.disabledSessionProviders, ...disabled };
        const next = Object.keys(projection).length ? projection : undefined;
        if (read === latestRead) known = next;
        return next;
      })
      .catch(() => known);
  };
}
