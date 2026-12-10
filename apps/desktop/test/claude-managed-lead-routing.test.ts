import { expect, it, vi } from "vitest";
import type { ClaudeBridge } from "../../../packages/backend/src/agents/claude/claude-bridge";
import type { ClaudeManagedReadOwner } from "../../../packages/backend/src/agents/claude/claude-managed-read";
import { routeLeadReports } from "../../../packages/backend/src/agents/lead-report-routing";
import type { MessageLeadReports } from "../../../packages/backend/src/message-lead-reports";

function fixture(alreadyAccepted?: boolean) {
  const bridge = {
    claimsExecution: vi.fn(() => true),
    canQueueLeadReport: vi.fn(() => true),
    holdsLeadEndpoint: vi.fn(() => true),
    queueReport: vi.fn(),
    reportReceipt: vi.fn(() => alreadyAccepted),
  };
  const managedClaude = {
    strictManagedOwnership: true,
    hasManagedSession: vi.fn(() => true),
    queueReport: vi.fn(),
  };
  const messages = { send: vi.fn() };
  const route = routeLeadReports({
    dataDir: "/unused-strict-routing-fixture",
    managedClaudeExecution: () => true,
    managedClaude: managedClaude as unknown as ClaudeManagedReadOwner,
    bridge: () => bridge as unknown as ClaudeBridge,
    loadWebIfNeeded: () => undefined,
    usesDsh: () => false,
    usesManagedControl: () => false,
    dshReports: messages as unknown as MessageLeadReports,
    managedReports: messages as unknown as MessageLeadReports,
  });
  return { bridge, managedClaude, route };
}

it("holds a new Lead report without writing to either executor while a terminal owns the session", async () => {
  const { bridge, managedClaude, route } = fixture();
  await expect(route("lead", "device", "Worker summary", () => true, "report-id")).rejects.toThrow(
    "session-open-elsewhere",
  );
  expect(bridge.queueReport).not.toHaveBeenCalled();
  expect(managedClaude.queueReport).not.toHaveBeenCalled();
});

it("uses a prior terminal receipt and still requires current authorization", async () => {
  const { bridge, managedClaude, route } = fixture(true);
  await expect(route("lead", "device", "Worker summary", () => false, "report-id")).rejects.toThrow(
    "report-authorization-changed",
  );
  expect(bridge.reportReceipt).not.toHaveBeenCalled();
  await expect(route("lead", "device", "Worker summary", () => true, "report-id")).resolves.toBe(
    true,
  );
  expect(bridge.reportReceipt).toHaveBeenCalledExactlyOnceWith("lead", "report-id");
  expect(bridge.queueReport).not.toHaveBeenCalled();
  expect(managedClaude.queueReport).not.toHaveBeenCalled();
});
