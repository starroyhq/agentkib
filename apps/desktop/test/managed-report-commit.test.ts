// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  LeadRegistry,
  defaultLeadScope,
} from "../../../packages/backend/src/orchestration-registry";
import {
  authorizeReportDraftEffect,
  commitLeadReportEffect,
  mutateLeadReport,
  openLeadReportDraft,
  saveLeadWithReportCommit,
  type ReportDraftEvidence,
} from "../../../packages/backend/src/orchestration/lead-report-commit";
import {
  permitReportRemoval,
  reportTransitionFacts,
} from "../../../packages/backend/src/orchestration/report-transition-authority";
import { countLeadAutoTurn } from "../../../packages/backend/src/orchestration/lead-auto-turns";
import { settleLeadReportDelivery } from "../../../packages/backend/src/orchestration/lead-report-wait";
import {
  appendReportPart,
  orderReportForFirstAttempt,
  recordReports,
  orderUsageBacklog,
  queueHeldReports,
  sealReportBatch,
  type ReportDelivery,
} from "../../../packages/backend/src/report-delivery";
import { workerReportPart } from "../../../packages/backend/src/worker-report-parts";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import { seedLeadFixture } from "./fixtures/seed-lead-fixture";

const temporary: string[] = [];
afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true });
});

const first = { reportId: "first", text: "original first draft", notBefore: 2_000 };
const second = { reportId: "second", text: "distinct second draft" };
const parked = { reportId: "parked", text: "retained until explicit restore" };

const completedReportPart = (text: string, occurredAt: number, sourceLaneId = text) => ({
  text,
  occurredAt,
  sourceLaneIds: [sourceLaneId],
  meta: workerReportPart({ sessionId: "worker", name: "worker", agent: "codex" }, occurredAt, {
    kind: "turn-ended",
    outcome: "completed",
    meta: { terminalTimeSource: "native" },
  }),
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "agentkib-report-write-"));
  temporary.push(root);
  const registry = new LeadRegistry(root, "boot");
  const { sessionId } = registry.create({
    sessionId: "lead",
    deviceId: "device",
    createdAt: "2026-12-04T12:00:00.000Z",
    scope: defaultLeadScope(["workspace"]),
    paused: true,
    reason: "user-paused",
  });
  seedLeadFixture(registry, sessionId, (lead) => {
    lead.reportDeliveries = [first, second];
    lead.providerParkedReports = [parked];
  });
  const reread = () => new LeadRegistry(root, "boot").get(sessionId)!;
  return { registry, root, sessionId, reread, before: reread() };
}

it("orders only complete report parts before first delivery", () => {
  const later = completedReportPart("later", 2_000);
  const earlier = completedReportPart("earlier", 1_000);
  const report = {
    reportId: "ordered",
    text: "later\n\nearlier",
    parts: [later, earlier],
  } satisfies ReportDelivery;
  expect(orderReportForFirstAttempt(report)?.parts?.map(({ text }) => text)).toEqual([
    "earlier",
    "later",
  ]);
});

it("does not infer order for unknown or withheld report parts", () => {
  const later = completedReportPart("later", 2_000);
  const earlier = completedReportPart("earlier", 1_000);
  const report = {
    reportId: "unknown",
    text: "later\n\nearlier",
    parts: [later, earlier],
    failure: { phase: "confirmation", code: "outcome-unknown" },
  } satisfies ReportDelivery;
  expect(orderReportForFirstAttempt(report)).toBeUndefined();
});

it("does not infer order from a withheld part alone", () => {
  const later = completedReportPart("later", 2_000);
  const earlier = {
    ...completedReportPart("earlier", 1_000),
    meta: { ...completedReportPart("earlier", 1_000).meta!, requiresUser: true },
  };
  const report = {
    reportId: "withheld",
    text: "later\n\nearlier",
    parts: [later, earlier],
  } satisfies ReportDelivery;
  expect(orderReportForFirstAttempt(report)).toBeUndefined();
});

it("does not use receipt times without native terminal evidence", () => {
  const later = completedReportPart("later", 2_000);
  const earlier = completedReportPart("earlier", 1_000);
  later.meta!.meta = { terminalTimeSource: "observed" };
  const report = {
    reportId: "observed-only",
    text: "later\n\nearlier",
    parts: [later, earlier],
  } satisfies ReportDelivery;
  expect(orderReportForFirstAttempt(report)).toBeUndefined();
});

it("applies ordering through the real first-attempt transaction", () => {
  const { registry, sessionId, reread } = fixture();
  const later = completedReportPart("later", 2_000);
  const earlier = completedReportPart("earlier", 1_000);
  const report = {
    reportId: "production-order",
    text: "later\n\nearlier",
    parts: [later, earlier],
  } satisfies ReportDelivery;
  seedLeadFixture(registry, sessionId, (lead) => {
    recordReports(lead, report.reportId, [earlier, later], false, 3_000);
    mutateLeadReport(lead, "collect", () => {
      lead.reportDeliveries![0]!.parts = [later, earlier];
      lead.reportDeliveries![0]!.text = report.text;
    });
  });
  const current = reread().reportDeliveries![0]!;
  const attempt = registry.beginReportAttempt(reread(), current);
  expect(attempt?.report.parts?.map(({ text }) => text)).toEqual(["earlier", "later"]);
  expect(reread().reportDeliveries?.[0]?.parts?.map(({ text }) => text)).toEqual([
    "earlier",
    "later",
  ]);
});

it.each(["unknown", "withheld"] as const)(
  "keeps %s order through the real first-attempt transaction",
  (state) => {
    const { registry, sessionId, reread } = fixture();
    const later = completedReportPart("later", 2_000);
    const earlier =
      state === "withheld"
        ? {
            ...completedReportPart("earlier", 1_000),
            meta: { ...completedReportPart("earlier", 1_000).meta!, requiresUser: true },
          }
        : completedReportPart("earlier", 1_000);
    const report = {
      reportId: `production-${state}`,
      text: "later\n\nearlier",
      parts: [later, earlier],
      ...(state === "unknown" && {
        failure: { phase: "confirmation", code: "outcome-unknown" as const },
      }),
    } satisfies ReportDelivery;
    seedLeadFixture(registry, sessionId, (lead) => {
      recordReports(lead, report.reportId, [earlier, later], false, 3_000);
      mutateLeadReport(lead, "collect", () => {
        lead.reportDeliveries![0]!.parts = [later, earlier];
        lead.reportDeliveries![0]!.text = report.text;
        if (report.failure) lead.reportDeliveries![0]!.failure = report.failure;
      });
    });
    const current = reread().reportDeliveries![0]!;
    const attempt = registry.beginReportAttempt(reread(), current);
    expect(attempt?.report.parts?.map(({ text }) => text)).toEqual(["later", "earlier"]);
  },
);

it.each(["matching", "different", "earlier revision", "same revision after rollback"] as const)(
  "applies a report removal only to its permitted item and transaction (%s)",
  (kind) => {
    const { registry, sessionId, reread, before } = fixture();
    let old: ReportDraftEvidence | undefined;
    if (kind === "earlier revision") {
      registry.updateReports(sessionId, (lead, _keys, database) => {
        old = permitReportRemoval(database, lead, lead.reportDeliveries![0]!, first, "remove");
      });
    } else if (kind === "same revision after rollback") {
      registry.updateMatchingReport(before, first, (lead, index, database) => {
        old = permitReportRemoval(database, lead, lead.reportDeliveries![index]!, first, "remove");
        return undefined;
      });
      expect(reread()).toEqual(before);
    }
    if (kind.includes("revision")) expect(old).toBeDefined();
    const afterPreparation = reread();
    const perform = () =>
      registry.updateReports(sessionId, (lead, _keys, database) => {
        const evidence =
          old ?? permitReportRemoval(database, lead, lead.reportDeliveries![0]!, first, "remove");
        expect(evidence).toBeDefined();
        commitLeadReportEffect(lead, "clear", evidence!, () => {
          lead.reportDeliveries!.splice(kind === "different" ? 1 : 0, 1);
        });
      });
    if (kind === "matching") {
      perform();
      expect(reread()).toMatchObject({ reportDeliveries: [second], revision: before.revision + 1 });
    } else {
      expect(perform).toThrow("managed-report-effect-required");
      expect(reread()).toEqual(afterPreparation);
    }
  },
);

it.each(["first", "second"] as const)(
  "derives removal from one report fact when a caller supplies a conflicting plan (%s)",
  (remove) => {
    const { registry, sessionId, reread, before } = fixture();
    const perform = () =>
      registry.updateReports(sessionId, (lead, _keys, database) => {
        const facts = reportTransitionFacts({
          action: "clear",
          currentGeneration: lead.createdAt,
          report: lead.reportDeliveries![0]!,
          expectedReportId: first.reportId,
          expectedText: first.text,
          expectedReportIds: [first.reportId],
          hasIndependentSource: true,
          scope: [lead.sessionId, lead.createdAt, lead.deviceId, lead.revision],
          writes: ["report:delivery:remove"],
        });
        const plan = { reportDeliveries: [remove === "first" ? second : first] };
        const evidence: ReportDraftEvidence = Reflect.apply(authorizeReportDraftEffect, undefined, [
          database,
          lead,
          facts,
          plan,
        ]);
        if (!evidence) throw new Error("managed-report-effect-required");
        commitLeadReportEffect(lead, "clear", evidence!, () => {
          lead.reportDeliveries!.splice(remove === "first" ? 0 : 1, 1);
        });
      });
    if (remove === "first") {
      perform();
      expect(reread()).toMatchObject({ reportDeliveries: [second], revision: before.revision + 1 });
    } else {
      expect(perform).toThrow("managed-report-effect-required");
      expect(reread()).toEqual(before);
    }
  },
);

it.each(["same write", "committed and reopened", "rolled back savepoint"] as const)(
  "keeps a report permission inside its originating write even on the same connection (%s)",
  (boundary) => {
    const { root, sessionId, reread, before } = fixture();
    const database = openManagedLedger(root)!;
    try {
      beginManagedLedgerWrite(database);
      if (boundary === "rolled back savepoint") database.exec("SAVEPOINT report_preparation");
      const raw = database
        .prepare("SELECT record FROM orchestration_leads WHERE session_id=?")
        .get(sessionId)!.record as string;
      const draft = structuredClone(before);
      openLeadReportDraft(database, draft);
      const evidence = permitReportRemoval(
        database,
        draft,
        draft.reportDeliveries![0]!,
        first,
        "remove",
      );
      expect(evidence).toBeDefined();
      if (boundary === "committed and reopened") {
        database.exec("COMMIT");
        beginManagedLedgerWrite(database);
      }
      if (boundary === "rolled back savepoint") {
        database.exec("ROLLBACK TO report_preparation; RELEASE report_preparation");
      }
      const current = boundary === "same write" ? draft : structuredClone(before);
      if (current !== draft) openLeadReportDraft(database, current);
      const consume = () =>
        commitLeadReportEffect(current, "clear", evidence!, () => {
          current.reportDeliveries!.splice(0, 1);
        });
      if (boundary === "same write") {
        consume();
        current.revision++;
        saveLeadWithReportCommit(database, sessionId, raw, current, current);
        database.exec("COMMIT");
        expect(reread()).toMatchObject({
          reportDeliveries: [second],
          revision: before.revision + 1,
        });
      } else {
        expect(consume).toThrow("managed-report-effect-required");
        database.exec("ROLLBACK");
        expect(reread()).toEqual(before);
      }
    } finally {
      database.close();
    }
  },
);

it.each(["matching", "swap remaining", "extra turns"] as const)(
  "commits only the expected ordinary settlement delta (%s)",
  (kind) => {
    const { registry, reread, before } = fixture();
    const settle = () =>
      settleLeadReportDelivery(registry, before, first, true, (current, turn) => {
        const milestone = countLeadAutoTurn(current, turn);
        if (kind === "swap remaining") current.reportDeliveries = [first];
        if (kind === "extra turns") current.autoTurns += 2;
        return milestone;
      });
    if (kind === "matching") {
      expect(settle()).toBe("delivered");
      expect(reread()).toMatchObject({ reportDeliveries: [second], autoTurns: 1 });
    } else {
      expect(settle).toThrow("managed-report-effect-required");
      expect(reread()).toEqual(before);
    }
  },
);

it.each(["release", "rollback"] as const)(
  "keeps the report write bound to the savepoint where it consumed the permission (%s)",
  (finish) => {
    const { root, sessionId, reread, before } = fixture();
    const database = openManagedLedger(root)!;
    try {
      beginManagedLedgerWrite(database);
      const entry = database.prepare("SELECT record FROM orchestration_leads WHERE session_id=?");
      const raw = entry.get(sessionId)!.record as string;
      const draft = structuredClone(before);
      openLeadReportDraft(database, draft);
      const evidence = permitReportRemoval(
        database,
        draft,
        draft.reportDeliveries![0]!,
        first,
        "remove",
      );
      expect(evidence).toBeDefined();
      database.exec("SAVEPOINT apply_report");
      commitLeadReportEffect(draft, "clear", evidence!, () => draft.reportDeliveries!.shift());
      if (finish === "rollback") database.exec("ROLLBACK TO apply_report");
      database.exec("RELEASE apply_report");
      draft.revision++;
      const save = () => saveLeadWithReportCommit(database, sessionId, raw, draft, draft);
      if (finish === "release") save();
      else expect(save).toThrow("managed-report-effect-required");
      database.exec("COMMIT");
      expect(reread()).toEqual(
        finish === "release"
          ? { ...before, reportDeliveries: [second], revision: before.revision + 1 }
          : before,
      );
    } finally {
      database.close();
    }
  },
);

it.each([
  "restore parked",
  "discard parked",
  "duplicate parked",
  "copy parked under a new id",
  "add without a parked source",
  "restore a frozen parked draft",
  "seal open",
  "append sourced details while sealing",
  "repeat seal",
  "reorder while sealing",
  "mark attempted while sealing",
  "replace text while sealing",
  "append unattributed details while sealing",
  "serialize a different report",
] as const)("preserves the exact member transitions of resume or seal (%s)", (kind) => {
  const { registry, sessionId, reread } = fixture();
  if (kind === "restore a frozen parked draft")
    seedLeadFixture(registry, sessionId, (lead) => {
      lead.providerParkedReports![0]!.failure = {
        phase: "confirmation",
        code: "legacy-outcome-unknown",
      };
    });
  const before = reread();
  const perform = () =>
    registry.update(sessionId, (lead) => {
      if (kind.includes("parked")) {
        mutateLeadReport(lead, "resume", () => {
          if (kind === "copy parked under a new id")
            lead.reportDeliveries!.unshift({ ...parked, reportId: randomUUID() });
          else if (kind === "add without a parked source")
            lead.reportDeliveries!.unshift({ reportId: randomUUID(), text: "invented" });
          else if (kind !== "discard parked")
            lead.reportDeliveries!.unshift(...lead.providerParkedReports!);
          if (kind.startsWith("restore ") || kind === "discard parked")
            delete lead.providerParkedReports;
        });
        return;
      }
      mutateLeadReport(lead, "seal", () => {
        sealReportBatch(lead.reportDeliveries![0]!);
        if (kind === "reorder while sealing") lead.reportDeliveries!.reverse();
        if (kind === "mark attempted while sealing") lead.reportDeliveries![0]!.attempted = true;
        if (kind === "replace text while sealing") lead.reportDeliveries![0]!.text = "replacement";
        if (kind.includes("details"))
          appendReportPart(lead.reportDeliveries![0]!, {
            text: "verified detail",
            occurredAt: 1_000,
            sourceLaneIds: kind === "append sourced details while sealing" ? ["lane"] : undefined,
          });
      });
      if (kind === "serialize a different report") {
        Object.defineProperty(lead.reportDeliveries![0], "toJSON", {
          value: () => ({ reportId: first.reportId, text: "replacement" }),
        });
      }
      if (kind === "repeat seal")
        mutateLeadReport(lead, "seal", () => sealReportBatch(lead.reportDeliveries![0]!));
    });
  if (kind === "restore parked") {
    perform();
    expect(reread().reportDeliveries).toEqual([parked, first, second]);
    expect(reread().providerParkedReports).toBeUndefined();
  } else if (kind === "append sourced details while sealing") {
    perform();
    expect(reread().reportDeliveries?.[0]).toMatchObject({
      reportId: first.reportId,
      text: `${first.text}\n\nverified detail`,
      sourceLaneIds: ["lane"],
      batchDeadline: first.notBefore,
    });
  } else if (kind === "seal open" || kind === "repeat seal") {
    perform();
    expect(reread().reportDeliveries).toEqual([
      { reportId: first.reportId, text: first.text, batchDeadline: first.notBefore },
      second,
    ]);
  } else {
    expect(perform).toThrow("managed-report-effect-required");
    expect(reread()).toEqual(before);
  }
});

it.each([
  "no source",
  "retain source",
  "discard source",
  "reuse source",
  "change text",
  "change source member",
  "reuse parked id",
  "reuse active id",
  "release in order",
  "merge into quota tail",
  "reassemble quota backlog",
] as const)("consumes the exact held report source once on resume (%s)", (kind) => {
  const { registry, sessionId, reread } = fixture();
  const early = { text: "early report", occurredAt: 1_000, sourceLaneIds: ["early"] };
  const later = { text: "later report", occurredAt: 3_000, sourceLaneIds: ["later"] };
  const waitingPart = { text: "waiting report", occurredAt: 2_000, sourceLaneIds: ["waiting"] };
  const waiting: ReportDelivery = {
    reportId: "waiting",
    ...waitingPart,
    parts: [waitingPart],
    failure: { phase: "enqueue", code: "usage-limit" },
  };
  seedLeadFixture(registry, sessionId, (lead) => {
    lead.reportDeliveries = [first, waiting];
    if (kind === "no source") {
      delete lead.providerParkedReports;
    } else {
      lead.pendingReports = [early.text, later.text];
      lead.pendingReportParts = [[early], [later]];
      if (kind === "reuse parked id") lead.providerParkedReports![0]!.reportId = randomUUID();
      if (kind === "reuse active id") lead.reportDeliveries[0]!.reportId = randomUUID();
    }
  });
  const before = reread();
  const perform = () =>
    registry.updateReports(sessionId, (lead) => {
      mutateLeadReport(lead, "resume", () => {
        if (kind === "no source") {
          lead.reportDeliveries!.push({ reportId: randomUUID(), text: "invented" });
          return;
        }
        if (kind === "reassemble quota backlog") {
          orderUsageBacklog(lead, (entry) => entry.reportId !== first.reportId);
          return;
        }
        queueHeldReports(lead, () => kind === "merge into quota tail");
        const released = lead.reportDeliveries![2];
        switch (kind) {
          case "retain source":
            lead.pendingReports = [...before.pendingReports];
            lead.pendingReportParts = structuredClone(before.pendingReportParts);
            break;
          case "discard source":
            lead.reportDeliveries!.pop();
            break;
          case "reuse source":
            lead.reportDeliveries!.push({ ...released!, reportId: randomUUID() });
            break;
          case "change text":
            released!.text = "changed body";
            break;
          case "change source member":
            released!.parts![0]!.sourceLaneIds = ["other"];
            released!.sourceLaneIds = ["other"];
            break;
          case "reuse parked id":
            released!.reportId = before.providerParkedReports![0]!.reportId;
            break;
          case "reuse active id":
            released!.reportId = before.reportDeliveries![0]!.reportId;
            lead.reportDeliveries!.shift();
            break;
        }
      });
    });
  if (
    kind === "release in order" ||
    kind === "merge into quota tail" ||
    kind === "reassemble quota backlog"
  ) {
    perform();
    const current = reread();
    expect(current.pendingReports).toEqual([]);
    expect(current.pendingReportParts).toBeUndefined();
    expect(current.providerParkedReports).toEqual(before.providerParkedReports);
    expect(current.revision).toBe(before.revision + 1);
    const expected =
      kind === "release in order"
        ? [first.text, waiting.text, early.text, later.text]
        : kind === "merge into quota tail"
          ? [first.text, [waiting.text, early.text, later.text].join("\n\n")]
          : [first.text, [early.text, waiting.text, later.text].join("\n\n")];
    expect(current.reportDeliveries?.map(({ text }) => text)).toEqual(expected);
  } else {
    expect(perform).toThrow("managed-report-effect-required");
    expect(reread()).toEqual(before);
  }
});
