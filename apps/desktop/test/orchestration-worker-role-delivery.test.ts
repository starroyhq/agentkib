import { describe, expect, it } from "vitest";
import {
  workerRoleDelivery,
  workerRoleGeneration,
} from "../../../packages/backend/src/orchestration/worker-role-delivery";

describe("Worker role delivery evidence", () => {
  const role = {
    label: "Review",
    description: "Read the spec",
    updatedBy: "user" as const,
    updatedAt: "2026-12-03T00:00:00Z",
  };
  const generation = "runner-generation";
  const history = [{ id: "anchor", kind: "agent-message" }];
  const observe = (previous: Parameters<typeof workerRoleDelivery>[0], now = 0) =>
    workerRoleDelivery(previous, role, generation, history, "next", true, now);

  it("reattaches before reaching twenty dispatches or a full day", () => {
    const first = observe(undefined).delivery!;
    let confirmed = { ...first, confirmed: true as const };
    for (let turn = 1; turn < 20; turn++) {
      const followup = observe(confirmed, turn);
      expect(followup.includeDescription).toBe(false);
      confirmed = { ...followup.delivery!, confirmed: true };
    }
    expect(observe(confirmed, 20).includeDescription).toBe(true);
    expect(observe({ ...first, confirmed: true }, 24 * 60 * 60_000).includeDescription).toBe(true);
  });

  it("keeps full roles when the history observation loses its anchor or the runner is unverified", () => {
    const sent = { ...observe(undefined).delivery!, confirmed: true as const };
    expect(
      workerRoleDelivery(sent, role, generation, [{ id: "unrelated" }], "next", true, 1)
        .includeDescription,
    ).toBe(true);
    const live = {
      runtimeBootId: "boot",
      executionMode: "managed",
      executionLocation: "agentkib",
      connectionGeneration: "process",
    };
    expect(workerRoleGeneration(live)).toBeNull();
    expect(workerRoleGeneration({ ...live, workerRoleContextGeneration: "boot" })).toBeNull();
    expect(
      workerRoleGeneration({ ...live, workerRoleContextGeneration: "process" }),
    ).not.toBeNull();
  });
});
