import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ClaudeBridgeReportStore,
  type QueuedReport,
  type ReturnedTerminalReport,
} from "../../../packages/backend/src/agents/claude/claude-bridge-reports";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import { readManagedClaudeReportReplay } from "../../../packages/backend/src/agents/claude/claude-lead-report-transfer";
import { startLocalRuntimeDiagnostics } from "../../../packages/backend/src/local-runtime-activity";
import {
  localRuntimeTracePaths,
  parseLocalRuntimeTraceRow,
} from "../../../packages/backend/src/local-runtime-trace";
import { controlReceiptFingerprint } from "../../../packages/backend/src/sessions/control-receipts";
import { ClaudeV0372ReportStore } from "./fixtures/claude-v0372-report-store";

const directories: string[] = [];
const deviceId = "device-a";

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const dataDir = realpathSync(mkdtempSync(path.join(tmpdir(), "agentkib-report-rollback-")));
  directories.push(dataDir);
  const root = path.join(dataDir, "claude-bridge");
  const bindingId = randomUUID();
  const sessionId = randomUUID();
  const older = () => new ClaudeV0372ReportStore(root);
  const newest = () => {
    const host = new ClaudeHostStateStore(dataDir, randomUUID());
    const bridge = new ClaudeBridgeReportStore(root);
    const owned = () => host.ownedTerminalReportIds(sessionId);
    return {
      host,
      bridge,
      queue: () => bridge.queue(bindingId, owned),
      addToTerminal: (item: QueuedReport) => bridge.push(bindingId, item.text, item.id, owned),
      addToManaged: (item: QueuedReport) => host.addReport(sessionId, deviceId, item.text, item.id),
      replayFromManaged: (id: string) => readManagedClaudeReportReplay(dataDir, sessionId, id),
      takeOver(beforeCleanup?: () => void) {
        const reports = bridge.queue(bindingId, owned);
        host.importTerminalHandover(sessionId, {}, reports, deviceId);
        beforeCleanup?.();
        const adopted = new Set(reports.map(({ id }) => id));
        bridge.saveQueue(
          bindingId,
          bridge.queue(bindingId, owned).filter(({ id }) => !adopted.has(id)),
        );
      },
      handBack(beforeCleanup?: () => void) {
        return host.drainReturnedTerminalReports(sessionId, (reports) => {
          const stored = bridge.importReturned(bindingId, reports, true, owned);
          beforeCleanup?.();
          return stored;
        });
      },
    };
  };
  return { dataDir, bindingId, sessionId, older, newest };
}

type Fixture = ReturnType<typeof fixture>;

function report(text = "One Worker report"): QueuedReport {
  return { id: randomUUID(), text };
}

function crash(): never {
  throw new Error("simulated crash");
}

function receiveTerminal(
  store: ClaudeBridgeReportStore | ClaudeV0372ReportStore,
  bindingId: string,
  expected: QueuedReport[],
) {
  expect(store.queue(bindingId)).toEqual(expected);
  store.acknowledge(bindingId, expected);
  store.saveQueue(bindingId, []);
  expect(store.queue(bindingId)).toEqual([]);
}

/** Initial import of one clean batch, then the transfer-era v0.37.2 F/R removal. */
function takeOverWithV0372(f: Fixture, item: QueuedReport) {
  const old = f.older();
  expect(old.queue(f.bindingId)).toEqual([item]);
  const host = f.newest().host;
  const { id, text, mergedIds = [] } = item;
  host.update(f.sessionId, (state) => {
    state.work.push({
      id,
      requestId: randomUUID(),
      deviceId,
      originDeviceId: deviceId,
      kind: "report",
      status: "pending",
      input: text,
      requiresAttachments: false,
      createdAt: new Date().toISOString(),
      report: null,
      usage: null,
      workerReportIds: [id, ...mergedIds],
    });
    state.terminalReportImports = {
      [id]: {
        deviceId,
        length: text.length,
        fingerprint: controlReceiptFingerprint(text),
        mergedIds,
      },
    };
  });
  old.acknowledge(f.bindingId, [item]);
  old.saveQueue(f.bindingId, []);
}

/** Old handback finalization keeps the import marker even when the work moved. */
function handBackWithV0372(f: Fixture, item: QueuedReport) {
  const old = f.older();
  const host = f.newest().host;
  const work = host.peek(f.sessionId)!.work;
  expect(work).toHaveLength(1);
  const { moved, remaining } = old.importReturned(f.bindingId, [item], true);
  expect(moved.has(item)).toBe(true);
  expect(remaining).toBe(false);
  host.update(f.sessionId, (state) => {
    state.work = state.work.filter(({ id }) => id !== work[0]!.id);
  });
}

function consumeManagedReport(f: Fixture, host: ClaudeHostStateStore) {
  const work = host.next(f.sessionId)!;
  host.claim(f.sessionId, work.id, deviceId);
  host.dispatched(f.sessionId, work.id);
  host.complete(f.sessionId, work.requestId, { success: true, usage: null });
  return work;
}

function extendBatchAfterRollback(f: Fixture, alreadySent = false) {
  const first = report("A".repeat(15869) + "😀".repeat(128));
  const second = report("B");
  const older = f.older();
  expect(older.push(f.bindingId, first.text, first.id)).toBe(false);
  const importing = f.newest();
  expect(() => importing.takeOver(crash)).toThrow("simulated crash");
  if (alreadySent)
    expect(consumeManagedReport(f, importing.host)).toMatchObject({
      id: first.id,
      workerReportIds: [first.id],
    });
  expect(older.push(f.bindingId, second.text, second.id)).toBe(true);
  const batch = { ...first, text: `${first.text}\n\n${second.text}`, mergedIds: [second.id] };
  expect(older.queue(f.bindingId)).toEqual([batch]);
  return { first, second, batch };
}

it.each([
  ["read", "failed"],
  ["write", "failed"],
  ["cleanup", "partial"],
] as const)(
  "traces an unoffered report restore %s failure without leaking payloads",
  async (failedStage, outcome) => {
    const f = fixture();
    const { host, bridge, addToTerminal } = f.newest();
    const item = report("private report fixture");
    addToTerminal(item);
    const fail = () => {
      throw new Error("private error fixture");
    };
    const restore = vi.fn((pending: readonly ReturnedTerminalReport[]) => {
      if (failedStage === "write") return fail();
      return host.restoreTerminalReports(f.sessionId, deviceId, pending);
    });
    if (failedStage === "read") vi.spyOn(bridge, "queue").mockImplementationOnce(fail);
    if (failedStage === "cleanup") vi.spyOn(bridge, "saveQueue").mockImplementationOnce(fail);

    const diagnostics = startLocalRuntimeDiagnostics(f.dataDir);
    try {
      bridge.restoreUnoffered(f.bindingId, restore, () => host.ownedTerminalReportIds(f.sessionId));
    } finally {
      await diagnostics.close();
    }

    expect(f.older().queue(f.bindingId)).toEqual([item]);
    expect(f.newest().host.peek(f.sessionId)?.work ?? []).toEqual(
      failedStage === "cleanup"
        ? [expect.objectContaining({ input: item.text, workerReportIds: [item.id] })]
        : [],
    );
    expect(restore).toHaveBeenCalledTimes(failedStage === "read" ? 0 : 1);

    const trace = readFileSync(localRuntimeTracePaths(f.dataDir)[0]!, "utf8");
    for (const privateValue of [
      item.text,
      item.id,
      f.bindingId,
      f.sessionId,
      "private error fixture",
    ])
      expect(trace).not.toContain(privateValue);
    const reports = trace
      .trim()
      .split("\n")
      .map((line) => parseLocalRuntimeTraceRow(JSON.parse(line)))
      .filter((event) => event?.kind === "request" && event.method === "orchestration.report");
    expect(reports).toEqual([
      {
        v: 1,
        at: expect.any(Number),
        kind: "request",
        method: "orchestration.report",
        durationMs: expect.any(Number),
        stage: `report-restore-${failedStage}`,
        outcome,
        reason: "report-storage-unavailable",
      },
    ]);
  },
);

describe("Claude report queue across v0.37.2 rollback and restart", () => {
  it("cleans a terminal batch after crashing between the host import and queue cleanup", () => {
    const f = fixture();
    const first = report();
    const second = report("Folded Worker report");
    const old = f.older();
    expect(old.push(f.bindingId, first.text, first.id)).toBe(false);
    expect(old.push(f.bindingId, second.text, second.id)).toBe(true);
    const combined = { ...first, text: `${first.text}\n\n${second.text}`, mergedIds: [second.id] };
    expect(() => f.newest().takeOver(crash)).toThrow("simulated crash");
    expect(f.older().queue(f.bindingId)).toEqual([combined]);

    const reopened = f.newest();
    const save = vi.spyOn(reopened.bridge, "saveQueue").mockImplementationOnce(crash);
    expect(reopened.queue()).toEqual([]);
    expect(f.older().queue(f.bindingId)).toEqual([combined]);
    save.mockRestore();
    expect(reopened.queue()).toEqual([]);
    expect(f.older().queue(f.bindingId)).toEqual([]);

    const next = reopened.host.next(f.sessionId)!;
    expect(next).toMatchObject({ input: combined.text, workerReportIds: [first.id, second.id] });
    reopened.host.claim(f.sessionId, next.id, deviceId);
    reopened.host.dispatched(f.sessionId, next.id);
    reopened.host.complete(f.sessionId, next.requestId, { success: true, usage: null });
    expect(f.newest().host.next(f.sessionId)).toBeNull();
  });

  it("returns an imported batch when adoption crashed before the managed record was saved", () => {
    const f = fixture();
    const item = report();
    f.older().push(f.bindingId, item.text, item.id);
    expect(() => f.newest().takeOver(crash)).toThrow("simulated crash");

    // A resumed terminal's first poll can drain this host state without a managed record.
    const resumed = f.newest();
    expect(resumed.queue()).toEqual([]);
    expect(resumed.handBack()).toBe(false);
    expect(resumed.host.next(f.sessionId)).toBeNull();
    receiveTerminal(resumed.bridge, f.bindingId, [item]);
    expect(f.newest().queue()).toEqual([]);
  });

  it("retries handback after crashing between the terminal append and host cleanup", () => {
    const f = fixture();
    const item = report();
    f.older().push(f.bindingId, item.text, item.id);
    f.newest().takeOver();
    expect(() => f.newest().handBack(crash)).toThrow("simulated crash");
    expect(f.older().queue(f.bindingId)).toEqual([item]);

    const resumed = f.newest();
    expect(resumed.queue()).toEqual([]);
    expect(resumed.handBack()).toBe(false);
    expect(resumed.host.next(f.sessionId)).toBeNull();
    receiveTerminal(resumed.bridge, f.bindingId, [item]);
    expect(f.newest().queue()).toEqual([]);
  });

  it("delivers a handback after adoption before an original delivery", () => {
    const f = fixture();
    const item = report();
    f.older().push(f.bindingId, item.text, item.id);
    f.newest().takeOver();
    expect(f.older().queue(f.bindingId)).toEqual([]);
    expect(f.older().receipts(f.bindingId).has(item.id)).toBe(false);

    const returned = f.newest();
    expect(returned.handBack()).toBe(false);
    expect(returned.host.next(f.sessionId)).toBeNull();
    receiveTerminal(returned.bridge, f.bindingId, [item]);
    expect(f.newest().handBack()).toBe(false);
    expect(f.newest().queue()).toEqual([]);
  });

  it("imports a returned batch again on a second adoption", () => {
    const f = fixture();
    const item = report();
    f.older().push(f.bindingId, item.text, item.id);
    const first = f.newest();
    first.takeOver();
    expect(first.host.peek(f.sessionId)?.terminalReportImports?.[item.id]).toBeDefined();
    expect(first.handBack()).toBe(false);
    expect(first.host.peek(f.sessionId)?.terminalReportImports?.[item.id]).toBeUndefined();
    expect(f.older().queue(f.bindingId)).toEqual([item]);

    const second = f.newest();
    second.takeOver();
    expect(second.host.peek(f.sessionId)?.work).toEqual([
      expect.objectContaining({ input: item.text, workerReportIds: [item.id] }),
    ]);
    expect(second.queue()).toEqual([]);
    expect(f.older().receipts(f.bindingId).has(item.id)).toBe(false);
  });

  it("uses the existing terminal receipt on a managed-route retry after adoption", () => {
    const f = fixture();
    const item = report();
    const old = f.older();
    old.push(f.bindingId, item.text, item.id);
    receiveTerminal(old, f.bindingId, [item]);

    const adopted = f.newest();
    adopted.takeOver();
    const retry = { ...item, text: "Different body on retry" };
    const result =
      adopted.bridge.receipts(f.bindingId).get(retry.id) ?? adopted.addToManaged(retry);
    expect(result).toBe(false);
    expect(adopted.host.next(f.sessionId)).toBeNull();
    expect(adopted.replayFromManaged(item.id)).toBeUndefined();
  });

  it("uses the managed receipt and import evidence on a terminal-route retry after handback", () => {
    const f = fixture();
    const taken = report("Previously imported");
    f.older().push(f.bindingId, taken.text, taken.id);
    const managed = f.newest();
    managed.takeOver();
    const next = managed.host.next(f.sessionId)!;
    managed.host.claim(f.sessionId, next.id, deviceId);
    managed.host.dispatched(f.sessionId, next.id);
    managed.host.complete(f.sessionId, next.requestId, { success: true, usage: null });
    expect(managed.replayFromManaged(taken.id)).toBe(false);

    const first = report("Managed first");
    const second = report("Managed folded");
    expect(managed.addToManaged(first)).toBe(false);
    expect(managed.addToManaged(second)).toBe(true);
    expect(managed.handBack()).toBe(false);

    const terminal = f.newest();
    const retry = (item: QueuedReport) =>
      terminal.replayFromManaged(item.id) ??
      terminal.addToTerminal({ ...item, text: "Different body on retry" });
    expect(retry(first)).toBe(false);
    expect(retry(second)).toBe(true);
    expect(retry(taken)).toBe(false);
    receiveTerminal(terminal.bridge, f.bindingId, [
      { ...first, text: `${first.text}\n\n${second.text}`, mergedIds: [second.id] },
    ]);
    expect(f.newest().host.next(f.sessionId)).toBeNull();
  });

  it("delivers a report queued by the new host after rolling back", () => {
    const f = fixture();
    const item = report();
    expect(f.newest().addToTerminal(item)).toBe(false);
    receiveTerminal(f.older(), f.bindingId, [item]);
    expect(f.newest().queue()).toEqual([]);
  });

  it("recognizes a new merged report retried by the older host", () => {
    const f = fixture();
    const first = report("First");
    const second = report("Merged");
    const newest = f.newest();
    expect(newest.addToTerminal(first)).toBe(false);
    expect(newest.addToTerminal(second)).toBe(true);

    const older = f.older();
    expect(older.push(f.bindingId, second.text, second.id)).toBe(true);
    receiveTerminal(older, f.bindingId, [
      { ...first, text: `${first.text}\n\n${second.text}`, mergedIds: [second.id] },
    ]);
    expect(f.newest().queue()).toEqual([]);
  });

  it("delivers after new adoption, v0.37.2 handback and a second upgrade", () => {
    const f = fixture();
    const item = report();
    f.older().push(f.bindingId, item.text, item.id);
    f.newest().takeOver();
    expect(f.older().receipts(f.bindingId).has(item.id)).toBe(false);
    handBackWithV0372(f, item);

    const upgraded = f.newest();
    expect(upgraded.host.peek(f.sessionId)?.terminalReportImports?.[item.id]).toBeDefined();
    expect(upgraded.queue()).toEqual([item]);
    receiveTerminal(upgraded.bridge, f.bindingId, [item]);
    expect(f.newest().queue()).toEqual([]);
  });

  it("restores a report returned by v0.37.2 despite the retained import receipt", () => {
    const f = fixture();
    const item = report();
    f.older().push(f.bindingId, item.text, item.id);
    f.newest().takeOver();
    handBackWithV0372(f, item);

    const upgraded = f.newest();
    const unoffered = upgraded.queue();
    expect(unoffered).toEqual([item]);
    expect(upgraded.host.restoreTerminalReports(f.sessionId, deviceId, unoffered)).toBe(true);
    // A crash before removing the bridge copy still leaves the hosted work authoritative.
    const restarted = f.newest();
    expect(restarted.queue()).toEqual([]);
    expect(restarted.host.restoreTerminalReports(f.sessionId, deviceId, unoffered)).toBe(true);
    expect(consumeManagedReport(f, restarted.host)).toMatchObject({ workerReportIds: [item.id] });
    expect(f.newest().host.next(f.sessionId)).toBeNull();
  });

  it("returns a v0.37.2 import after upgrading even if the old host wrote a terminal receipt", () => {
    const f = fixture();
    const item = report();
    f.older().push(f.bindingId, item.text, item.id);
    takeOverWithV0372(f, item);
    expect(f.older().receipts(f.bindingId).get(item.id)).toBe(false);

    const upgraded = f.newest();
    expect(upgraded.handBack()).toBe(false);
    expect(f.older().receipts(f.bindingId).has(item.id)).toBe(false);
    expect(upgraded.host.peek(f.sessionId)?.terminalReportImports?.[item.id]).toBeUndefined();
    receiveTerminal(upgraded.bridge, f.bindingId, [item]);
    expect(f.newest().queue()).toEqual([]);
  });
  it("replaces a pending managed copy with the extended batch on a second takeover", () => {
    const f = fixture();
    const { first, second, batch } = extendBatchAfterRollback(f);
    const upgraded = f.newest();
    upgraded.takeOver();
    expect(upgraded.queue()).toEqual([]);
    expect(upgraded.host.peek(f.sessionId)?.work).toHaveLength(1);
    expect(consumeManagedReport(f, upgraded.host)).toMatchObject({
      input: batch.text,
      workerReportIds: [first.id, second.id],
    });
    expect(upgraded.host.next(f.sessionId)).toBeNull();
  });

  it("completes handback when a terminal batch already covers the pending managed report", () => {
    const f = fixture();
    const { first, batch } = extendBatchAfterRollback(f);
    const upgraded = f.newest();
    expect(upgraded.handBack()).toBe(false);
    expect(upgraded.host.peek(f.sessionId)?.work).toEqual([]);
    expect(upgraded.host.peek(f.sessionId)?.terminalReportImports?.[first.id]).toBeUndefined();
    expect(upgraded.queue()).toEqual([batch]);
    receiveTerminal(upgraded.bridge, f.bindingId, [batch]);
    expect(f.newest().queue()).toEqual([]);
  });

  it("assigns a fresh work id when a terminal batch overlaps a previously completed report", () => {
    const f = fixture();
    const { first, second, batch } = extendBatchAfterRollback(f, true);
    const upgraded = f.newest();
    upgraded.takeOver();
    expect(upgraded.host.peek(f.sessionId)?.work).toMatchObject([
      { id: first.id, status: "succeeded" },
      { status: "pending", workerReportIds: [first.id, second.id] },
    ]);
    const sent = consumeManagedReport(f, upgraded.host);
    expect(sent.id).not.toBe(first.id);
    expect(sent.input).toBe(batch.text);
    expect(upgraded.host.next(f.sessionId)).toBeNull();
  });

  it.each(["managed command", "terminal import"] as const)(
    "reuses a %s across routes after the lead changes device",
    (evidence) => {
      const f = fixture();
      const item = report();
      if (evidence === "managed command") f.newest().addToManaged(item);
      else {
        f.older().push(f.bindingId, item.text, item.id);
        f.newest().takeOver();
      }

      const reopened = f.newest();
      expect(() => reopened.host.addReport(f.sessionId, "new-device", item.text, item.id)).toThrow(
        "request-id-reused-with-different-input",
      );
      const replay = reopened.replayFromManaged(item.id);
      expect(replay).toBe(false);
      expect(replay ?? reopened.addToTerminal(item)).toBe(false);
      expect(reopened.queue()).toEqual([]);
    },
  );
});
