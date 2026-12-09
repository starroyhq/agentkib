import { expect, it, vi } from "vitest";
import { agentAccountHandler } from "./agent-account";
import type { TrustedIpcHandler } from "./registrar";

it("accepts only the main window's own frame for provider login", () => {
  const authorized = vi.fn<() => boolean>().mockReturnValue(false);
  const request = vi.fn().mockResolvedValue({ started: "terminal" });
  const invoke = agentAccountHandler(authorized, () => ({ request }));
  const event = {} as Parameters<TrustedIpcHandler>[0];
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
