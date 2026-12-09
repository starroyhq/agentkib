import { expect, it, vi } from "vitest";
import { registerAgentAccountIpc } from "./agent-account";
import type { TrustedIpcHandler } from "./registrar";

it("accepts only the main window's own frame for provider login", () => {
  const handle = vi.fn<(channel: string, handler: TrustedIpcHandler) => void>();
  const authorized = vi.fn<() => boolean>().mockReturnValue(false);
  const request = vi.fn().mockResolvedValue({ started: "terminal" });
  registerAgentAccountIpc(handle, authorized, () => ({ request }));
  const [channel, invoke] = handle.mock.calls[0]!;
  const event = {} as Parameters<TrustedIpcHandler>[0];
  expect(channel).toBe("agentkib:home:agent-account");
  expect(() => invoke(event, { agent: "codex", action: "login" })).toThrow(
    "agent_account_untrusted_renderer",
  );
  expect(request).not.toHaveBeenCalled();
  authorized.mockReturnValue(true);
  expect(() => invoke(event, { agent: "codex", action: "login", args: ["logout"] })).toThrow(
    "invalid_agent_account_request",
  );
  expect(request).not.toHaveBeenCalled();
  expect(invoke(event, { agent: "codex", action: "login" })).toBeInstanceOf(Promise);
  expect(request).toHaveBeenCalledExactlyOnceWith("localRuntime.agentAccount", {
    agent: "codex",
    action: "login",
  });
});
