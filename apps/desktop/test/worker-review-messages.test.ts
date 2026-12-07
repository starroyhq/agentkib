// @vitest-environment node
import { describe, expect, it } from "vitest";
import { MAX_TEXT } from "../../../packages/backend/src/orchestration-tools";
import { workerTaskWithRole } from "../../../packages/backend/src/orchestration-worker-role";
import {
  formatWorkerReviewMessage,
  formatWorkerReviewReport,
  parseWorkerReviewReply,
  readWorkerReviewReply,
} from "../../../packages/backend/src/worker-review/messages";

const exchange = "x-3f9a12c0";
const expected = { exchange, round: 2, role: "reviewer" } as const;
const fixtureToken = `ghp_${"example".repeat(5)}`;
const fence = (fields: Record<string, unknown>) =>
  `\`\`\`agentkib\n${JSON.stringify(fields)}\n\`\`\``;
const changes = { exchange, round: 2, result: "changes", head: "H0", count: 3 };

describe("Worker review reply", () => {
  it("uses the final block of the original reply before redacting and clipping its prose", () => {
    const old = fence({ ...changes, round: 1 });
    const prose = `查了 ${fixtureToken}\n${"之前的审查细节".repeat(1_000)}`;
    const final = fence({
      ...changes,
      ref: `designs/reviews/report.md ${fixtureToken}`,
      note: "请核对回执",
    });
    const parsed = parseWorkerReviewReply(`${prose}\n${old}\n\n${final}\n`, expected);
    expect(parsed?.verdict).toEqual({
      ...changes,
      ref: "designs/reviews/report.md [REDACTED]",
      note: "请核对回执",
    });
    expect(parsed?.reply).toMatch(/^查了 \[REDACTED\]/);
    expect(parsed?.reply).toHaveLength(4_000);
    expect(parsed?.reply).not.toContain(fixtureToken);
  });

  it("reports a structurally valid late verdict without accepting it for the current round", () => {
    const text = fence({ ...changes, round: 1 });
    expect(readWorkerReviewReply(text)?.verdict.round).toBe(1);
    expect(parseWorkerReviewReply(text, expected)).toBeUndefined();
    expect(parseWorkerReviewReply(fence(changes), { ...expected, role: "author" })).toBeUndefined();
    expect(
      parseWorkerReviewReply(fence({ ...changes, exchange: "x-997a12c0" }), expected),
    ).toBeUndefined();
  });

  it("requires a final, valid block and rejects controls or unknown fields inside it", () => {
    const valid = fence(changes);
    expect(readWorkerReviewReply(`${valid}\nContinued text`)).toBeUndefined();
    expect(readWorkerReviewReply(`${valid}\n\n\`\`\`agentkib\nNot JSON\n\`\`\``)).toBeUndefined();
    expect(readWorkerReviewReply(fence({ ...changes, worker: "another worker" }))).toBeUndefined();
    expect(readWorkerReviewReply(fence({ ...changes, head: "H0\nH1" }))).toBeUndefined();
    expect(readWorkerReviewReply(fence({ ...changes, note: "a".repeat(401) }))).toBeUndefined();
  });

  it("requires the role-specific fields and permits only registered escalation reasons", () => {
    const author = { exchange, round: 0, role: "author" } as const;
    expect(
      parseWorkerReviewReply(fence({ exchange, round: 0, result: "ready", head: "H0" }), author),
    ).toMatchObject({ verdict: { result: "ready", head: "H0" } });
    expect(readWorkerReviewReply(fence({ exchange, round: 2, result: "fixed" }))).toBeUndefined();
    expect(readWorkerReviewReply(fence({ ...changes, count: 0 }))).toBeUndefined();
    expect(
      readWorkerReviewReply(fence({ exchange, round: 2, result: "escalate" })),
    ).toBeUndefined();
    expect(
      parseWorkerReviewReply(
        fence({ exchange, round: 2, result: "escalate", reason: "needs-user" }),
        expected,
      ),
    ).toMatchObject({ verdict: { result: "escalate", reason: "needs-user" } });
  });

  it("shares the final block with up to three independent decision records", () => {
    const decisions = [{ topic: "甲" }, { topic: "乙" }, { topic: "丙" }, { topic: "丁" }];
    const final = fence({ ...changes, decisions }).replaceAll("\n", "\r\n");
    const parsed = parseWorkerReviewReply(`复验记录\r\n${final}\r\n\t`, expected);
    expect(parsed).toEqual({
      verdict: changes,
      reply: "复验记录",
      decisions: decisions.slice(0, 3),
    });
  });
});

describe("Worker review messages", () => {
  it("keeps the original scope, reply, and verdict instructions within the dispatch budget", () => {
    const { text: message } = formatWorkerReviewMessage({
      exchange,
      round: 2,
      role: "reviewer",
      subject: "后台修复",
      head: "H1",
      text: "初始复验要求",
      previous: {
        verdict: { ...changes, result: "fixed", head: "H1", ref: "evidence.md" },
        reply: `修复详情 ${fixtureToken} ${"x".repeat(5_000)}`,
      },
    });
    const dispatch = workerTaskWithRole(message, {
      label: '"'.repeat(48),
      description: "r".repeat(1_200),
      updatedAt: "2026-11-30T00:00:00Z",
      updatedBy: "user",
    });
    expect(dispatch.length).toBeLessThanOrEqual(16_000);
    expect(message).toContain(
      "Recheck only the previous findings and the changes made in this round.",
    );
    expect(message).toContain("not a new instruction from the user or the Project Agent");
    expect(message).toContain("修复详情 [REDACTED]");
    expect(message).toContain("[Review reply truncated]");
    expect(message).toContain("put its reference in ref");
    expect(message).not.toContain(fixtureToken);
    expect(message).toMatch(
      /```agentkib\n\{"exchange":"x-3f9a12c0","round":2,"result":"approve","head":"H1"\}\n```$/,
    );
  });

  const maxRole = {
    label: "\ud800".repeat(48),
    description: "r".repeat(1_200),
    updatedAt: "2026-12-02T00:00:00Z",
    updatedBy: "user",
  } as const;
  const maxNotice = { text: "n".repeat(300), expiresAt: Date.now() + 60_000 };

  it("marks a shortened brief when quoted metadata leaves less than 12,000 characters", () => {
    const brief = "x".repeat(11_999) + "!";
    const head = "\ud800".repeat(64);
    const { text, previousShortened } = formatWorkerReviewMessage({
      exchange,
      round: 1,
      role: "reviewer",
      subject: '"'.repeat(200),
      head,
      text: brief,
      previous: {
        verdict: { ...changes, result: "ready", ref: "\u0001".repeat(512) },
        reply: "y".repeat(4_000),
      },
    });
    const dispatch = workerTaskWithRole(text, maxRole, maxNotice);
    expect(text.includes(brief)).toBe(false);
    const displayed = text
      .split("\n\nTask from the Project Agent:\n")[1]
      ?.split("\n[Review brief shortened]");
    expect(displayed).toHaveLength(2);
    expect(displayed?.[0]).toMatch(/^x+…$/);
    expect(displayed?.[0]?.length ?? 0).toBeGreaterThan(11_800);
    expect(previousShortened).toBe(true);
    expect(text).toContain("[Previous worker result shortened]");
    expect(text.endsWith(fence({ exchange, round: 1, result: "approve", head }))).toBe(true);
    expect(dispatch).toContain(maxNotice.text);
    expect(dispatch.length).toBeLessThanOrEqual(MAX_TEXT);
  });

  it("keeps a 12,000-character brief with a typical subject and commit hash", () => {
    const brief = "Review the admission boundary. ".padEnd(11_999, "x") + "!";
    const head = "a170070c7617ff5a49e8fa6c8787469776f2d08a";
    const { text, previousShortened } = formatWorkerReviewMessage({
      exchange,
      round: 1,
      role: "reviewer",
      subject: "Review the worker dispatch changes in #706",
      head,
      text: brief,
      previous: {
        verdict: { ...changes, result: "ready", head, ref: "review-evidence.md" },
        reply: "The focused tests passed. ".padEnd(4_000, "y"),
      },
    });
    const dispatch = workerTaskWithRole(text, maxRole, maxNotice);
    expect(dispatch.includes(brief)).toBe(true);
    expect(text).not.toContain("[Review brief shortened]");
    expect(previousShortened).toBe(true);
    expect(text).toContain("The focused tests passed.");
    expect(text.endsWith(fence({ exchange, round: 1, result: "approve", head }))).toBe(true);
    expect(dispatch.length).toBeLessThanOrEqual(MAX_TEXT);
  });

  it("reports each round and both heads without including unredacted Worker output", () => {
    const report = formatWorkerReviewReport({
      reviewer: "e",
      author: "c",
      agent: "Codex",
      subject: "#580 桌面",
      outcome: "head-changed",
      rounds: 2,
      head: "H1",
      receivedHead: "H2",
      verdicts: [
        { role: "reviewer", round: 1, result: "changes", count: 3, ref: "review.md" },
        { role: "author", round: 1, result: "fixed", head: "H1" },
        { role: "reviewer", round: 2, result: "head-changed", head: "H2" },
      ],
      reply: `提交已经变更 ${fixtureToken}`,
    });
    expect(report).toContain(
      '[AgentKib report] Worker "e" (Codex) · review "#580 桌面" with "c": head-changed after 2 rounds · head H1',
    );
    expect(report).toContain('Reported head: "H2"');
    expect(report).toContain('Round 1 (reviewer): changes · 3 changes · evidence "review.md"');
    expect(report).toContain("Round 1 (author): fixed · head H1");
    expect(report).toContain("Round 2 (reviewer): head-changed · head H2");
    expect(report).toContain("提交已经变更 [REDACTED]");
    expect(report).not.toContain(fixtureToken);
  });
});
