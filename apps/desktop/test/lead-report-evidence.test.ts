// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  defaultLeadScope,
  LeadRegistry,
} from "../../../packages/backend/src/orchestration-registry";
import { countLeadAutoTurn } from "../../../packages/backend/src/orchestration/lead-auto-turns";
import { reportDeliveryBoundary } from "../../../packages/backend/src/orchestration/lead-report-wait";
import { seedLeadFixture } from "./fixtures/seed-lead-fixture";

it.each(["open", "held before attempt", "held before settlement"] as const)(
  "uses the current ordinary report evidence when %s",
  (state) => {
    const root = mkdtempSync(join(tmpdir(), "agentkib-report-evidence-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const registry = new LeadRegistry(root, "boot");
    const reportId = randomUUID();
    registry.create({
      sessionId: "lead",
      deviceId: "device",
      createdAt: "2026-12-01T00:00:00.000Z",
      scope: defaultLeadScope(["workspace"]),
      paused: false,
      reason: null,
    });
    seedLeadFixture(registry, "lead", (lead) => {
      lead.reportDeliveries = [{ reportId, text: "Report payload" }];
    });
    const lead = registry.observeLead("lead")!;
    const report = lead.reportDeliveries![0]!;
    const boundary = reportDeliveryBoundary(registry, lead, report, countLeadAutoTurn);
    const hold = () => {
      expect(
        registry.delayReportDelivery(lead, report, Date.now(), {
          phase: "confirmation",
          code: "legacy-outcome-unknown",
        }),
      ).toBe(true);
    };
    if (state === "held before attempt") hold();
    const attempt = registry.beginReportAttempt(lead, report);
    if (state === "held before settlement") hold();

    const outcome = attempt ? boundary.settle(true) : undefined;
    const reopened = new LeadRegistry(root, "boot").observeLead(lead.sessionId)!;

    expect(Boolean(attempt)).toBe(state !== "held before attempt");
    if (state === "open") {
      expect(outcome).toBe("delivered");
      expect(reopened.reportDeliveries).toEqual([]);
      expect(reopened.autoTurns).toBe(1);
    } else {
      expect(outcome).toBeUndefined();
      expect(reopened.reportDeliveries).toEqual([
        expect.objectContaining({
          reportId,
          text: "Report payload",
          failure: { phase: "confirmation", code: "legacy-outcome-unknown" },
        }),
      ]);
      expect(reopened.autoTurns).toBe(0);
    }
  },
);
