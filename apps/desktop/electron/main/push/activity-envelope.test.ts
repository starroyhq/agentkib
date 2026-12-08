// @vitest-environment node
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  NOTIFICATION_ACTIVITY_LIMITS as limits,
  type NotificationActivityEnvelopeV2,
} from "@agentkib/runtime-protocol";
import { activitySummary, activityV2, fitActivityV2 } from "./activity-envelope";
import { openPushEnvelope } from "./envelope-fixture";
import { sealPushEnvelope } from "./envelope";

const device = "test-desktop";
const phone = generateKeyPairSync("x25519");
const recipient = phone.publicKey.export({ format: "jwk" }).x!;
const seal = (body: NotificationActivityEnvelopeV2) => sealPushEnvelope(recipient, device, body);
const content = { startedAt: 1796116800, waiting: 2, running: 7, need: "approval" };
const p = {
  id: "session-ledger",
  a: "claude-code",
  k: "approval",
  t: "账单".repeat(15),
  m: "git status",
} as const;
const r = Array.from({ length: 3 }, (_, index) => ({
  id: "running-" + index,
  a: "codex",
  t: "目录".repeat(10),
  s: 1796116880,
}));
const c = "fixture-computer";
const size = (body: NotificationActivityEnvelopeV2) =>
  Buffer.byteLength(JSON.stringify({ ...content, activityEnvelope: seal(body) }));

describe("live activity v2", () => {
  it("emits the shared v2 contract for a waiting card and the light end", () => {
    const examples = JSON.parse(
      readFileSync(
        new URL(
          "../../../../../packages/runtime-protocol/test/fixtures/live-activity-envelopes.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    for (const [detail, fixture] of [
      [
        activityV2({
          computer: "desk-studio",
          priority: {
            sessionId: "session-ledger",
            agent: "claude-code",
            category: "approval",
            count: 2,
            title: "交易对账",
            time: new Date(1796116820 * 1000).toISOString(),
            summary: "pytest tests/test_csv_export.py -q",
          },
        }),
        examples.waiting,
      ],
      [activityV2({ computer: "desk-studio" }), examples.ended],
    ] as const) {
      const payload = fitActivityV2(fixture.clearContentState, detail, seal);
      expect(
        openPushEnvelope(payload.activityEnvelope!, phone.privateKey, recipient, device),
      ).toEqual(fixture.decryptedEnvelope);
    }
  });

  it("counts the final UTF-8 content state with real encryption and strips fields in order", () => {
    const variants: NotificationActivityEnvelopeV2[] = [
      { v: 2, c, p, r, rm: 2 },
      { v: 2, c, p, r: r.slice(0, 2), rm: 3 },
      { v: 2, c, p, r: r.slice(0, 1), rm: 4 },
      { v: 2, c, p, rm: 5 },
      { v: 2, c, p: { ...p, m: undefined }, rm: 5 },
      { v: 2, c, p: { ...p, m: undefined, t: undefined }, rm: 5 },
    ];
    for (const expected of variants) {
      const exactBudget = size(expected);
      const result = fitActivityV2(content, variants[0]!, seal, exactBudget);
      expect(Buffer.byteLength(JSON.stringify(result))).toBe(exactBudget);
      expect(
        openPushEnvelope(result.activityEnvelope!, phone.privateKey, recipient, device),
      ).toEqual(JSON.parse(JSON.stringify(expected)));
    }
    expect(fitActivityV2(content, variants[0]!, seal, size(variants.at(-1)!) - 1)).toEqual(content);
  });

  it("keeps the actual content state at most 2,048 bytes with escaped text and large identifiers", () => {
    const detail = activityV2({
      computer: "😀".repeat(50),
      priority: {
        sessionId: "i".repeat(1500),
        agent: "claude-code",
        category: "question",
        count: 2,
        title: '"\\'.repeat(100),
        summary: "题".repeat(40),
      },
      runningItems: r.map((row) => ({
        sessionId: row.id,
        agent: row.a,
        title: row.t,
        startedAt: row.s * 1000,
        activeWorkers: 10,
      })),
      runningMore: 2,
    });
    expect(Buffer.byteLength(detail.c!)).toBeLessThanOrEqual(limits.computerBytes);
    expect(Buffer.byteLength(detail.p!.t!)).toBeLessThanOrEqual(limits.priorityTitleBytes);
    const payload = fitActivityV2(content, detail, seal);
    expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThanOrEqual(2048);
    expect(payload).toEqual(content);
  });

  it("fits a question by Unicode code point and omits ambiguous command prefixes", () => {
    const question = activitySummary("question", { summary: "核对😀".repeat(32) + "\n尾" });
    expect(Buffer.byteLength(question!)).toBeLessThanOrEqual(limits.summaryBytes);
    expect(question).toMatch(/…$/);
    expect(question).not.toMatch(/[\n\uFFFD]/);
    expect(activitySummary("approval", { summary: "git status" })).toBe("git status");
    expect(activitySummary("approval", { summary: "git status\nnext" })).toBeUndefined();
    expect(
      activitySummary("approval", { summary: "git status " + "a".repeat(128) }),
    ).toBeUndefined();
  });
});
