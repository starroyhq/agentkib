import {
  LOCAL_RUNTIME_AGENT_ACCOUNT,
  localAgentAccountRequest,
} from "@agentkib/backend/local-runtime-ipc";
import type { RuntimeHost } from "../runtime-host";
import type { TrustedIpcHandler } from "./registrar";

export function agentAccountHandler(
  fromMainFrame: (event: Parameters<TrustedIpcHandler>[0]) => boolean,
  runtime: () => Pick<RuntimeHost, "request">,
): TrustedIpcHandler {
  return (event, input) => {
    if (!fromMainFrame(event)) throw new Error("agent_account_untrusted_renderer");
    const request = localAgentAccountRequest(input);
    if (!request) throw new Error("invalid_agent_account_request");
    return runtime().request(LOCAL_RUNTIME_AGENT_ACCOUNT, request);
  };
}
