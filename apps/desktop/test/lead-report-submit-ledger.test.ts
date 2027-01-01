// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import {
  defaultLeadScope,
  LeadRegistry,
} from "../../../packages/backend/src/orchestration-registry";
import { LeadReportSubmitLedger } from "../../../packages/backend/src/orchestration/lead-report-submit-ledger";

import { parkProviderWork } from "../../../packages/backend/src/sessions/provider-policy-work";

const digest = createHash("sha256").update("synthetic report").digest("hex");

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "agentkib-report-permit-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const registry = new LeadRegistry(dir, "boot-a");
  const lead = {
    sessionId: "lead",
    deviceId: "device",
    createdAt: "2026-12-15T00:00:00.000Z",
    paused: false,
    reason: null,
    scope: defaultLeadScope(["workspace"]),
  };
  registry.create(lead);
  const ledger = new LeadReportSubmitLedger(dir);
  const gate = () => ledger.state(lead.sessionId)!;
  const audit = () => expect(ledger.resolvePriorOutbox(gate(), () => true)).toBe(true);
  function pause() {
    registry.update(lead.sessionId, (current) => {
      current.paused = true;
      current.reason = "user-paused";
    });
    return gate();
  }
  function resume() {
    registry.update(lead.sessionId, (current) => {
      current.paused = false;
      current.reason = null;
    });
    return gate();
  }
  function offer(overrides: Partial<Parameters<typeof ledger.offer>[1]> = {}) {
    return ledger.offer(gate(), {
      nativeSessionId: "native",
      workspaceId: "workspace",
      bindingId: "binding",
      leaseId: "lease",
      terminalInstanceId: "terminal",
      hostBootId: "boot-a",
      deviceId: "device",
      authorizationRevision: "permission-a",
      nativeProcess: { pid: 42, start: "synthetic-process-start" },
      reportId: randomUUID(),
      mergedIds: [],
      fingerprint: digest,
      receiptMode: "taken",
      independent: false,
      ...overrides,
    });
  }
  return { dir, ledger, registry, lead, gate, audit, pause, resume, offer };
}

it.each(["taken", "durable"] as const)(
  "seals an offered %s report when pause wins and allows one new attempt after resume",
  (receiptMode) => {
    const f = fixture();
    f.audit();
    const item = f.offer({ receiptMode })!;
    const closed = f.pause();
    expect(f.ledger.grant(item, "boot-a", () => true)).toBe(false);
    expect(f.ledger.confirmPause(closed)).toBe("confirmed");
    f.resume();
    expect(f.ledger.grant(item, "boot-a", () => true)).toBe(false);
    const revised = f.offer({ reportId: item.reportId, receiptMode })!;
    expect(revised.attemptId).not.toBe(item.attemptId);
    expect(f.ledger.grant(revised, "boot-a", () => true)).toBe(true);
    expect(f.ledger.grant(revised, "boot-a", () => true)).toBe(false);
  },
);

it.each(["taken", "durable"] as const)(
  "recovers a committed %s grant even when its reply is lost across restart",
  (receiptMode) => {
    const f = fixture();
    f.audit();
    const item = f.offer({ receiptMode, mergedIds: ["other-report"] })!;
    const revision = f.registry.get("lead")!.revision;
    expect(f.ledger.grant(item, "boot-a", () => true)).toBe(true);
    expect(f.registry.get("lead")!.revision).toBe(revision);
    const closed = f.pause();
    const restarted = new LeadReportSubmitLedger(f.dir);
    expect(restarted.grant(item, "boot-b", () => true)).toBe(false);
    expect(restarted.confirmPause(closed)).toBe("checking");
    expect(restarted.settle({ ...item, leaseId: "new-lease" }, { kind: "abandoned" })).toBe(false);
    expect(restarted.settle(item, { kind: "started", nativeMessageId: "native-message" })).toBe(
      true,
    );
    expect(restarted.confirmPause(closed)).toBe("confirmed");
    expect(restarted.attempt(item.attemptId)).toMatchObject({ phase: "started" });
    f.resume();
    expect(f.offer({ reportId: "other-report", bindingId: "replacement" })).toBeNull();
    expect(restarted.settle(item, { kind: "delivered", nativeMessageId: "native-message" })).toBe(
      true,
    );
    expect(restarted.settle(item, { kind: "abandoned" })).toBe(false);
  },
);

it("preserves pause generations and rejects late confirmation after resume, re-pause, and release", () => {
  const f = fixture();
  f.audit();
  const first = f.pause();
  const repeated = f.pause();
  expect(repeated).toMatchObject({ pauseId: first.pauseId, generation: first.generation });
  f.resume();
  const second = f.pause();
  expect(second.pauseId).not.toBe(first.pauseId);
  expect(f.ledger.confirmPause(first)).toBe("superseded");
  expect(f.ledger.confirmPause(second)).toBe("confirmed");
  f.registry.remove("lead");
  f.registry.create(f.lead);
  expect(f.gate().registrationId).not.toBe(first.registrationId);
  expect(f.ledger.confirmPause(second)).toBe("superseded");
});

it("advances a paused report gate after a committed resume policy change", () => {
  const f = fixture();
  f.audit();
  const previous = f.pause();
  const granted = f.offer({ independent: true, nativeSessionId: "granted-native" })!;
  const offered = f.offer({ independent: true })!;
  expect(f.ledger.grant(granted, "boot-a", () => true)).toBe(true);
  expect(f.ledger.attempt(offered.attemptId)?.phase).toBe("offered");

  f.registry.update("lead", (lead) => {
    lead.resumeOnMessage = true;
  });

  const current = f.gate();
  expect(current).toMatchObject({
    registrationId: previous.registrationId,
    generation: previous.generation + 1,
  });
  expect(current.pauseId).not.toBe(previous.pauseId);
  expect(f.registry.get("lead")).toMatchObject({ paused: true, reason: "user-paused" });
  expect(f.ledger.confirmPause(previous)).toBe("superseded");
  expect(f.ledger.attempt(offered.attemptId)?.phase).toBe("abandoned");
  expect(f.ledger.attempt(granted.attemptId)?.phase).toBe("granted");
  expect(f.ledger.grant(offered, "boot-a", () => true)).toBe(false);
  const next = f.offer({ independent: true, reportId: offered.reportId });
  expect(next).toMatchObject({ generation: current.generation });
  expect(next?.attemptId).not.toBe(offered.attemptId);
  expect(f.ledger.settle(granted, { kind: "started", nativeMessageId: "heard" })).toBe(true);
});

it("rolls back the lead and original report offers if resume policy gate storage fails", () => {
  const f = fixture();
  f.audit();
  const previous = f.pause();
  const before = f.registry.get("lead");
  const granted = f.offer({ independent: true, nativeSessionId: "granted-native" })!;
  const offered = f.offer({ independent: true })!;
  expect(f.ledger.grant(granted, "boot-a", () => true)).toBe(true);
  const db = openManagedLedger(f.dir)!;
  onTestFinished(() => db.close());
  db.exec(`CREATE TRIGGER reject_resume_policy BEFORE UPDATE ON lead_report_submit_gates
    WHEN NEW.generation<>OLD.generation
    BEGIN SELECT RAISE(ABORT, 'fixture policy write failed'); END`);

  expect(() =>
    f.registry.update("lead", (lead) => {
      lead.resumeOnMessage = true;
    }),
  ).toThrow("fixture policy write failed");

  expect(f.registry.get("lead")).toEqual(before);
  expect(f.gate()).toMatchObject(previous);
  expect(f.ledger.attempt(granted.attemptId)?.phase).toBe("granted");
  expect(f.ledger.attempt(offered.attemptId)?.phase).toBe("offered");
  expect(f.ledger.grant(offered, "boot-a", () => true)).toBe(true);
});

it("removes only the released lead gate and seals only its ungranted reports", () => {
  const f = fixture();
  f.audit();
  const granted = f.offer({ nativeSessionId: "granted-native" })!;
  const offered = f.offer()!;
  expect(f.ledger.grant(granted, "boot-a", () => true)).toBe(true);
  f.registry.create({ ...f.lead, sessionId: "another-lead" });
  const other = f.ledger.state("another-lead");

  expect(f.registry.remove("lead")).toBeTruthy();

  const db = openManagedLedger(f.dir)!;
  onTestFinished(() => db.close());
  expect(
    db.prepare("SELECT session_id FROM lead_report_submit_gates ORDER BY session_id").all(),
  ).toEqual([{ session_id: "another-lead" }]);
  expect(f.ledger.state("another-lead")).toMatchObject(other!);
  expect(f.ledger.attempt(granted.attemptId)?.phase).toBe("granted");
  expect(f.ledger.attempt(offered.attemptId)?.phase).toBe("abandoned");
});

it("holds confirmation without evidence about the prior outbox and grant is denied", () => {
  const f = fixture();
  expect(f.offer()).toBeNull();
  const closed = f.pause();
  expect(f.ledger.confirmPause(closed)).toBe("checking");
  expect(f.ledger.resolvePriorOutbox(closed, () => false)).toBe(false);
  expect(f.ledger.confirmPause(closed)).toBe("checking");
  expect(f.ledger.resolvePriorOutbox(closed, () => true)).toBe(true);
  expect(f.ledger.confirmPause(closed)).toBe("confirmed");
});

it("counts unresolved prior bindings against capacity without blocking settlement", () => {
  const f = fixture();
  f.audit();
  for (let i = 0; i < 64; i++) {
    f.ledger.trackOutbox(
      {
        bindingId: `old-${i}`,
        nativeSessionId: `old-native-${i}`,
        sessionId: `old-session-${i}`,
      },
      true,
    );
  }
  expect(f.offer()).toBeNull();
  f.ledger.confirmPriorOutboxExit("old-native-0");
  expect(f.offer()).not.toBeNull();
});

it("bounds abandoned history per binding and never grants a cleared old ID", () => {
  const f = fixture();
  f.audit();
  const initial = f.offer()!;
  expect(f.ledger.settle(initial, { kind: "abandoned" })).toBe(true);
  for (let i = 0; i < 24; i++) {
    const item = f.offer()!;
    expect(f.ledger.settle(item, { kind: "abandoned" })).toBe(true);
  }
  expect(f.ledger.attempt(initial.attemptId)).toBeUndefined();
  expect(f.ledger.grant(initial, "boot-a", () => true)).toBe(false);
});

it("prevents an abandoned offer or changed caller from gaining a late grant", () => {
  const f = fixture();
  f.audit();
  const item = f.offer()!;
  expect(f.ledger.grant({ ...item, hostBootId: "boot-b" }, "boot-b", () => true)).toBe(false);
  expect(f.ledger.grant(item, "boot-a", () => false)).toBe(false);
  expect(f.ledger.settle(item, { kind: "abandoned" })).toBe(true);
  expect(f.ledger.grant(item, "boot-a", () => true)).toBe(false);
  expect(f.ledger.settle(item, { kind: "abandoned" })).toBe(true);
  expect(f.ledger.settle(item, { kind: "started", nativeMessageId: "late" })).toBe(false);
});

it("permits only one live grant on the native target across bindings and receipt modes", () => {
  const f = fixture();
  f.audit();
  const first = f.offer({ mergedIds: ["alias"] })!;
  const second = f.offer({ bindingId: "second-binding", receiptMode: "durable" })!;
  expect(f.offer({ reportId: "alias", bindingId: "third-binding" })).toBeNull();
  expect(f.ledger.grant(first, "boot-a", () => true)).toBe(true);
  expect(f.ledger.grant(second, "boot-a", () => true)).toBe(false);
  expect(f.ledger.settle(first, { kind: "abandoned" })).toBe(true);
  expect(f.ledger.grant(second, "boot-a", () => true)).toBe(true);
});

it("rolls back a failed lead pause and a failed grant before any success can be returned", () => {
  const f = fixture();
  f.audit();
  const item = f.offer()!;
  const db = openManagedLedger(f.dir)!;
  onTestFinished(() => db.close());
  db.exec(`
    CREATE TRIGGER fail_closed BEFORE UPDATE ON orchestration_leads
    WHEN json_extract(NEW.record, '$.paused') = 1
    BEGIN SELECT RAISE(ABORT, 'fixture lead failure'); END;
    CREATE TRIGGER fail_grant BEFORE UPDATE ON lead_report_submit_attempts
    WHEN NEW.phase = 'granted'
    BEGIN SELECT RAISE(ABORT, 'fixture grant failure'); END;
  `);
  expect(() => f.pause()).toThrow("fixture lead failure");
  expect(f.gate().pauseId).toBeNull();
  expect(f.registry.get("lead")?.paused).toBe(false);
  expect(() => f.ledger.grant(item, "boot-a", () => true)).toThrow("fixture grant failure");
  expect(f.ledger.attempt(item.attemptId)).toMatchObject({ phase: "offered" });
  db.exec("DROP TRIGGER fail_closed; DROP TRIGGER fail_grant");
  expect(f.ledger.grant(item, "boot-a", () => true)).toBe(true);
  expect(f.ledger.confirmPause(f.pause())).toBe("checking");
});

type Step = "grant" | "pause" | "reply" | "write" | "evidence" | "restart" | "confirm";
const prerequisites: Record<Step, Step[]> = {
  grant: [],
  pause: ["grant"],
  reply: ["grant"],
  write: ["reply"],
  evidence: ["write"],
  restart: ["grant"],
  confirm: ["pause"],
};

function interleavings(prefix: Step[] = []): Step[][] {
  const candidates = (Object.keys(prerequisites) as Step[]).filter(
    (step) =>
      !prefix.includes(step) && prerequisites[step].every((before) => prefix.includes(before)),
  );
  return candidates.length === 0
    ? [prefix]
    : candidates.flatMap((step) => interleavings([...prefix, step]));
}

expect(interleavings()).toHaveLength(60);

it.each(interleavings().map((steps) => [steps.join(" → "), steps] as const))(
  "keeps pause confirmation after proof in the persisted interleaving %s",
  (_label, steps) => {
    const f = fixture();
    f.audit();
    const item = f.offer()!;
    let ledger = f.ledger;
    let registry = f.registry;
    let confirmation: Parameters<typeof ledger.confirmPause>[0] | undefined;
    let writes = 0;
    for (const step of steps) {
      switch (step) {
        case "grant":
          expect(ledger.grant(item, "boot-a", () => true)).toBe(true);
          break;
        case "pause":
          registry.update("lead", (lead) => {
            lead.paused = true;
            lead.reason = "user-paused";
          });
          confirmation = ledger.state("lead")!;
          break;
        case "restart":
          registry = new LeadRegistry(f.dir, "boot-b");
          registry.get("lead");
          ledger = new LeadReportSubmitLedger(f.dir);
          break;
        case "write":
          writes++;
          break;
        case "evidence":
          expect(ledger.settle(item, { kind: "started", nativeMessageId: "matching-native" })).toBe(
            true,
          );
          break;
        case "confirm": {
          const known = steps.indexOf("evidence") < steps.indexOf("confirm");
          expect(ledger.confirmPause(confirmation!)).toBe(known ? "confirmed" : "checking");
          if (known) expect(writes).toBe(1);
          break;
        }
      }
    }
    expect(writes).toBe(1);
    expect(ledger.confirmPause(confirmation!)).toBe("confirmed");
  },
);

it("treats writer contention as a failed grant and does not clear committed occupancy", () => {
  const f = fixture();
  f.audit();
  const item = f.offer()!;
  const writer = openManagedLedger(f.dir)!;
  try {
    writer.exec("BEGIN IMMEDIATE");
    expect(() => f.ledger.grant(item, "boot-a", () => true)).toThrow(/locked|busy/);
    writer.exec("ROLLBACK");
    expect(f.ledger.attempt(item.attemptId)?.phase).toBe("offered");
    expect(f.ledger.grant(item, "boot-a", () => true)).toBe(true);
    writer.exec("BEGIN IMMEDIATE");
    expect(() => f.ledger.settle(item, { kind: "abandoned" })).toThrow(/locked|busy/);
    writer.exec("ROLLBACK");
    expect(f.ledger.confirmPause(f.pause())).toBe("checking");
  } finally {
    writer.close();
  }
});

it("waits for exits bound to the original process and keeps delivery unresolved after exit", () => {
  const f = fixture();
  f.audit();
  const item = f.offer()!;
  expect(f.ledger.grant(item, "boot-a", () => true)).toBe(true);
  const paused = f.pause();
  expect(f.ledger.settle(item, { kind: "terminated", process: { pid: 42, start: "reused" } })).toBe(
    false,
  );
  expect(f.ledger.confirmPause(paused)).toBe("checking");
  expect(f.ledger.settle(item, { kind: "terminated", process: item.nativeProcess! })).toBe(true);
  expect(f.ledger.confirmPause(paused)).toBe("confirmed");
  expect(f.ledger.attempt(item.attemptId)?.phase).toBe("terminated");
  f.resume();
  expect(f.offer({ reportId: item.reportId })).toBeNull();
});

it("keeps the independent briefing exception under pause without bypassing revocation", () => {
  const f = fixture();
  f.audit();
  const paused = f.pause();
  expect(f.offer()).toBeNull();
  const briefing = f.offer({ independent: true })!;
  expect(f.ledger.grant(briefing, "boot-a", () => true)).toBe(true);
  expect(f.ledger.confirmPause(paused)).toBe("confirmed");
  f.registry.update("lead", (lead) => {
    lead.reason = "authorization-changed";
  });
  expect(f.offer({ independent: true })).toBeNull();
  expect(f.ledger.confirmPause(paused)).toBe("superseded");
});

it("refuses the seventeenth held batch without losing the first after release", () => {
  const f = fixture();
  f.audit();
  const first = f.offer()!;
  const held = Array.from({ length: 15 }, () => f.offer());
  expect(held).not.toContain(null);
  expect(f.offer()).toBeNull();
  expect(f.ledger.grant(first, "boot-a", () => true)).toBe(true);
  expect(f.registry.remove("lead")).toBe(true);
  expect(f.ledger.attempt(first.attemptId)?.phase).toBe("granted");
  expect(f.ledger.attempt(held[0]!.attemptId)?.phase).toBe("abandoned");
});

it("checks unresolved occupancy from another binding of the same native target", () => {
  const f = fixture();
  f.audit();
  const granted = f.offer()!;
  expect(f.ledger.grant(granted, "boot-a", () => true)).toBe(true);
  f.registry.create({ ...f.lead, sessionId: "aliased-lead" });
  const alias = f.ledger.state("aliased-lead")!;
  expect(f.ledger.resolvePriorOutbox(alias, () => true)).toBe(true);
  f.registry.update("aliased-lead", (lead) => {
    lead.paused = true;
    lead.reason = "user-paused";
  });
  const paused = f.ledger.state("aliased-lead")!;
  expect(f.ledger.confirmPause(paused, granted.nativeSessionId)).toBe("checking");
  expect(f.ledger.settle(granted, { kind: "abandoned" })).toBe(true);
  expect(f.ledger.confirmPause(paused, granted.nativeSessionId)).toBe("confirmed");
});

it("closes the same gate when the provider policy parks a lead directly in SQLite", () => {
  const f = fixture();
  f.audit();
  const pending = f.offer()!;
  const writer = openManagedLedger(f.dir)!;
  try {
    writer.exec("BEGIN IMMEDIATE");
    parkProviderWork(writer, "antigravity", (id) =>
      id === "lead" ? { agent: "antigravity", title: null, workspace_id: "workspace" } : null,
    );
    writer.exec("COMMIT");
    const closed = f.ledger.state("lead");
    expect(closed?.pauseId).toEqual(expect.any(String));
    expect(f.ledger.attempt(pending.attemptId)?.phase).toBe("abandoned");
    expect(f.ledger.confirmPause(closed!)).toBe("confirmed");
  } finally {
    writer.close();
  }
});

it("keeps an unrelated lead gate unchanged during direct provider parking", () => {
  const f = fixture();
  f.audit();
  f.registry.create({ ...f.lead, sessionId: "other-lead" });
  const otherBefore = f.ledger.state("other-lead")!;
  const writer = openManagedLedger(f.dir)!;
  try {
    writer.exec("BEGIN IMMEDIATE");
    parkProviderWork(writer, "antigravity", (id) =>
      id === "lead" ? { agent: "antigravity", title: null, workspace_id: "workspace" } : null,
    );
    writer.exec("COMMIT");
    expect(f.ledger.state("other-lead")).toMatchObject({
      generation: otherBefore.generation,
      pauseId: null,
      confirmed: otherBefore.confirmed,
    });
  } finally {
    writer.close();
  }
});
