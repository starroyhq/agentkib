import { randomUUID } from "node:crypto";
import fs, { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClaudeBridgeReportStore,
  type QueuedReport,
} from "../../../packages/backend/src/agents/claude/claude-bridge-reports";
import { withManagedLedgerReader } from "../../../packages/backend/src/managed-ledger";
import { ClaudeV0372ReportStore } from "./fixtures/claude-v0372-report-store";

const directories: string[] = [];
function fixture() {
  const dataDir = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-report-rollback-")));
  directories.push(dataDir);
  const root = path.join(dataDir, "claude-bridge");
  const bindingId = randomUUID();
  const sessionId = randomUUID();
  return {
    dataDir,
    bindingId,
    sessionId,
    oldQueueFile: path.join(root, "lead-reports", `${bindingId}.json`),
    oldReceiptFile: path.join(root, "lead-report-receipts", `${bindingId}.json`),
    previous: () => new ClaudeV0372ReportStore(root),
    current: () => new ClaudeBridgeReportStore(root),
  };
}

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function acknowledge(
  bridge: ClaudeBridgeReportStore,
  bindingId: string,
  sessionId: string,
  reports: QueuedReport[],
): string[] {
  bridge.offer(bindingId, sessionId, reports, true);
  const ids = reports.map(({ id }) => id);
  const offered = bridge.queue(bindingId, sessionId).filter((report) => ids.includes(report.id));
  expect(offered.map(({ id }) => id)).toEqual(ids);
  expect(offered.every((report) => report.offered && report.nativeReceipt)).toBe(true);
  bridge.remove(bindingId, sessionId, offered, true);
  return ids;
}

describe("Claude report queue across v0.37.2 rollback", () => {
  it("clears the migrated copy and reads post-downgrade additions after upgrading again", () => {
    const { bindingId, sessionId, oldQueueFile, previous, current } = fixture();
    const a = { id: randomUUID(), text: "Report A" };
    const b = { id: randomUUID(), text: "Report B" };
    const c = { id: randomUUID(), text: "Report C" };
    previous().push(bindingId, a.text, a.id);
    expect(previous().queue(bindingId)).toEqual([a]);
    expect(existsSync(oldQueueFile)).toBe(true);

    const upgraded = current();
    const first = upgraded.queue(bindingId, sessionId);
    expect(first).toEqual([a]);
    expect(existsSync(oldQueueFile)).toBe(false);
    const delivered = acknowledge(upgraded, bindingId, sessionId, first);
    upgraded.push(bindingId, sessionId, b.text, b.id);

    const downgraded = previous();
    expect(downgraded.queue(bindingId)).toEqual([]);
    downgraded.push(bindingId, c.text, c.id);
    expect(previous().queue(bindingId)).toEqual([c]);

    const reupgraded = current();
    const pending = reupgraded.queue(bindingId, sessionId);
    expect(pending).toEqual([b, c]);
    expect(existsSync(oldQueueFile)).toBe(false);
    delivered.push(...acknowledge(reupgraded, bindingId, sessionId, pending));
    expect(delivered).toEqual([a.id, b.id, c.id]);
    expect(current().queue(bindingId, sessionId)).toEqual([]);
    expect(previous().queue(bindingId)).toEqual([]);
  });

  it("drains both releases' full queues in offer-size batches after restarting", () => {
    const { bindingId, sessionId, oldQueueFile, previous, current } = fixture();
    const batches = (kind: string) =>
      Array.from({ length: 16 }, (_, index) => ({
        id: randomUUID(),
        // Two such reports exceed the enqueue merge budget.
        text: `${kind} ${index} ${"x".repeat(8_200)}`,
      }));
    const pending = batches("Current report");
    const writtenAfterDowngrade = batches("Older report");
    const upgraded = current();
    for (const { id, text } of pending) upgraded.push(bindingId, sessionId, text, id);
    const downgraded = previous();
    for (const { id, text } of writtenAfterDowngrade) downgraded.push(bindingId, text, id);

    const combined = [...pending, ...writtenAfterDowngrade];
    expect(current().queue(bindingId, sessionId)).toEqual(combined);
    expect(existsSync(oldQueueFile)).toBe(false);
    expect(previous().queue(bindingId)).toEqual([]);

    const delivered: string[] = [];
    for (let offset = 0; offset < combined.length; offset += 4) {
      const restarted = current();
      const restoredPending = restarted.queue(bindingId, sessionId);
      expect(restoredPending).toEqual(combined.slice(offset));
      delivered.push(...acknowledge(restarted, bindingId, sessionId, restoredPending.slice(0, 4)));
    }
    expect(delivered).toEqual(combined.map(({ id }) => id));
    expect(current().queue(bindingId, sessionId)).toEqual([]);
  });

  it("honors a v0.37.2 intake ACK when the matching payload survived without proving native delivery", () => {
    const { bindingId, sessionId, dataDir, oldQueueFile, oldReceiptFile, previous, current } =
      fixture();
    const primary = randomUUID();
    const alias = randomUUID();
    const waiting = { id: randomUUID(), text: "Unclaimed report" };
    const downgraded = previous();
    downgraded.push(bindingId, "First claimed report", primary);
    expect(downgraded.push(bindingId, "Merged claimed report", alias)).toBe(true);
    const offered = downgraded
      .queue(bindingId)
      .map((report) => ({ ...report, offered: true as const }));
    downgraded.saveQueue(bindingId, offered);
    downgraded.push(bindingId, waiting.text, waiting.id);
    downgraded.acknowledge(bindingId, offered);
    expect(existsSync(oldQueueFile)).toBe(true);
    expect(existsSync(oldReceiptFile)).toBe(true);
    expect(previous().queue(bindingId)).toEqual([waiting]);

    const upgraded = current();
    expect(upgraded.queue(bindingId, sessionId)).toEqual([waiting]);
    expect(existsSync(oldQueueFile)).toBe(false);
    expect(existsSync(oldReceiptFile)).toBe(false);
    const receipts = withManagedLedgerReader(dataDir, (database) => {
      const row = database.prepare(
        "SELECT merged, terminal_ack FROM claude_report_admissions WHERE session_id=? AND report_id=?",
      );
      return [row.get(sessionId, primary), row.get(sessionId, alias)];
    });
    expect(receipts).toEqual([
      { merged: 0, terminal_ack: 0 },
      { merged: 1, terminal_ack: 0 },
    ]);
    expect(acknowledge(upgraded, bindingId, sessionId, [waiting])).toEqual([waiting.id]);
    expect(current().queue(bindingId, sessionId)).toEqual([]);
  });

  it.each(["none", "append", "acknowledge"] as const)(
    "reconciles a committed import after cleanup failed and the older runtime would %s",
    (downgradedChange) => {
      const { bindingId, sessionId, dataDir, oldQueueFile, previous, current } = fixture();
      const report = { id: randomUUID(), text: "Report behind a failed cleanup" };
      const extra = { id: randomUUID(), text: "New report added in the older runtime" };
      previous().push(bindingId, report.text, report.id);
      const remove = fs.rmSync;
      const failRemoval = vi.spyOn(fs, "rmSync").mockImplementation((file, options) => {
        if (file === oldQueueFile)
          throw Object.assign(new Error("fixture cleanup denied"), { code: "EACCES" });
        return remove(file, options);
      });
      syncBuiltinESMExports();
      try {
        expect(() => current().queue(bindingId, sessionId)).toThrow();
        expect(previous().queue(bindingId)).toEqual([report]);
        const imported = withManagedLedgerReader(dataDir, (database) =>
          database
            .prepare("SELECT record FROM claude_terminal_report_queues WHERE binding_id=?")
            .get(bindingId),
        );
        expect(JSON.parse(String(imported?.record))).toEqual([report]);
      } finally {
        failRemoval.mockRestore();
        syncBuiltinESMExports();
      }

      const downgraded = previous();
      if (downgradedChange === "append")
        expect(downgraded.push(bindingId, extra.text, extra.id)).toBe(true);
      if (downgradedChange === "acknowledge") {
        const offered = [{ ...report, offered: true as const }];
        downgraded.saveQueue(bindingId, offered);
        downgraded.acknowledge(bindingId, offered);
      }

      const expected =
        downgradedChange === "acknowledge"
          ? []
          : downgradedChange === "append"
            ? [{ ...report, text: `${report.text}\n\n${extra.text}`, mergedIds: [extra.id] }]
            : [report];
      const restarted = current();
      expect(restarted.queue(bindingId, sessionId)).toEqual(expected);
      expect(existsSync(oldQueueFile)).toBe(false);
      if (downgradedChange === "acknowledge") {
        const receipt = withManagedLedgerReader(dataDir, (database) =>
          database
            .prepare(
              "SELECT terminal_ack FROM claude_report_admissions WHERE session_id=? AND report_id=?",
            )
            .get(sessionId, report.id),
        );
        expect(receipt).toEqual({ terminal_ack: 0 });
      } else {
        expect(acknowledge(restarted, bindingId, sessionId, expected)).toEqual([report.id]);
      }
      expect(current().queue(bindingId, sessionId)).toEqual([]);
    },
  );
});
