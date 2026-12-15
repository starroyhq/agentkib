import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { describe, expect, it } from "vitest";
import { continuationPreflightReason } from "../electron/main/web/continuation-reason";
import { loginRefusalAgent } from "../src/features/settings/agent-account-login-reasons";

describe("desktop refusal boundary -> inline account login contract (S2)", () => {
  it("preserves reachable Devin and Antigravity preflight login refusals into inline login", () => {
    const devinCode = continuationPreflightReason(REMOTE_ERROR_CODES.devinLoginRequired);
    expect(devinCode).toBe("devin-login-required");
    expect(loginRefusalAgent("devin", devinCode)).toBe("devin");

    const agyCode = continuationPreflightReason(REMOTE_ERROR_CODES.antigravityLoginRequired);
    expect(agyCode).toBe("antigravity-login-required");
    expect(loginRefusalAgent("antigravity", agyCode)).toBe("antigravity");
  });

  it("keeps non-whitelisted preflight codes collapsed and never maps installation refusals to login", () => {
    // Do NOT relax the remote preflight allowlist: these stay collapsed to control_preflight_rejected.
    const codexCollapsed = continuationPreflightReason(REMOTE_ERROR_CODES.accountUnavailable);
    expect(codexCollapsed).toBe(REMOTE_ERROR_CODES.controlPreflightRejected);
    expect(loginRefusalAgent("codex", codexCollapsed)).toBeUndefined();

    const claudeCollapsed = continuationPreflightReason("claude-auth-failed");
    expect(claudeCollapsed).toBe(REMOTE_ERROR_CODES.controlPreflightRejected);
    expect(loginRefusalAgent("claude-code", claudeCollapsed)).toBeUndefined();

    // Real Claude options() unavailability code is unverified-installation, not a login refusal.
    expect(
      loginRefusalAgent("claude-code", REMOTE_ERROR_CODES.unverifiedInstallation),
    ).toBeUndefined();

    // Non-login Devin refusals must never map to inline login.
    const untrustedCode = continuationPreflightReason(REMOTE_ERROR_CODES.devinWorkspaceUntrusted);
    expect(untrustedCode).toBe("devin-workspace-untrusted");
    expect(loginRefusalAgent("devin", untrustedCode)).toBeUndefined();
  });
});
