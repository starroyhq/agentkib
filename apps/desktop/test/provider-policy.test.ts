// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimManagedCommand,
  finishManagedCommand,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import {
  ProviderPolicyControl,
  providerPolicyRequest,
} from "../../../packages/backend/src/sessions/provider-policy-control";
import {
  captureProviderWork,
  initializeProviderWork,
  parkAntigravityActivationWork,
  parkProviderWork,
  restoreParkedProviderReports,
} from "../../../packages/backend/src/sessions/provider-policy-work";
import type { Lead } from "../../../packages/backend/src/orchestration-registry";
import { ProviderPolicy } from "../../../packages/backend/src/sessions/provider-policy";
import {
  SessionProviderRegistry,
  type SessionProviders,
} from "../../../packages/backend/src/session-provider";
import { antigravityAcpEnabled } from "../../../packages/backend/src/agents/antigravity/acp-enabled";
import { disabledSessionProviderReader } from "../electron/main/web/disabled-session-providers";

let dir: string | undefined;
function dataDir() {
  return (dir = mkdtempSync(path.join(tmpdir(), "agentkib-provider-policy-")));
}
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
  vi.useRealTimers();
});

describe("Provider master switch policy", () => {
  it("is independent of ACP eligibility and only affects the two providers in this release", () => {
    const home = dataDir();
    const environment = { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "0" };
    const policy = new ProviderPolicy(home, environment);
    expect(antigravityAcpEnabled(environment)).toBe(false);
    expect(policy.disabledSessionProviders()).toEqual({});
    expect(
      new ProviderPolicy(home, {
        AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1",
        AGENTKIB_DISABLED_SESSION_PROVIDERS: " antigravity, unknown, codex ",
      }).disabledSessionProviders(),
    ).toEqual({ antigravity: "session-unavailable" });
  });

  it("keeps disablement across reboot and honors forced disablement on reopen", () => {
    const root = dataDir();
    const policy = new ProviderPolicy(root, {});
    const park = vi.fn();
    policy.change("devin", false, park);
    expect(park).toHaveBeenCalledExactlyOnceWith(expect.anything(), 1);
    const forced = new ProviderPolicy(root, { AGENTKIB_DISABLED_SESSION_PROVIDERS: "devin" });
    expect(forced.disabledSessionProviders()).toEqual({ devin: "session-unavailable" });
    expect(() => forced.change("devin", true, park)).toThrow("session-unavailable");
    const rebooted = new ProviderPolicy(root, {});
    expect(rebooted.isEnabled("devin")).toBe(false);
    rebooted.change("devin", true, park);
    expect(park).toHaveBeenLastCalledWith(expect.anything(), 2);
    expect(new ProviderPolicy(root, {}).isEnabled("devin")).toBe(true);
  });

  it("rolls back both settings and work when lifecycle persistence fails", () => {
    const root = dataDir();
    const policy = new ProviderPolicy(root, {});
    policy.change("antigravity", false, () => {});
    expect(() =>
      policy.change("antigravity", true, (db) => {
        db.exec("CREATE TABLE should_rollback(id INTEGER PRIMARY KEY)");
        throw new Error("fixture lifecycle write failed");
      }),
    ).toThrow("fixture lifecycle write failed");
    expect(policy.isEnabled("antigravity")).toBe(false);
    const reloaded = new ProviderPolicy(root, {});
    expect(reloaded.isEnabled("antigravity")).toBe(false);
    reloaded.change("antigravity", true, (db, revision) => {
      expect(revision).toBe(2);
      expect(
        db.prepare("SELECT name FROM sqlite_master WHERE name = 'should_rollback'").get(),
      ).toBeUndefined();
    });
  });

  it("keeps the emergency gate closed when startup cannot park work", () => {
    const root = dataDir();
    new ProviderPolicy(root, {}).change("devin", false, () => {});
    const policy = new ProviderPolicy(root, { AGENTKIB_DISABLED_SESSION_PROVIDERS: "devin" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(() =>
        policy.parkForced((database) => {
          database.exec("CREATE TABLE rolled_back(id INTEGER PRIMARY KEY)");
          throw new Error("simulated startup parking failure");
        }),
      ).not.toThrow();
      expect(warn).toHaveBeenCalledOnce();
      expect(policy.launchRevision("devin")).toBeUndefined();
      policy.parkForced((database) => {
        expect(
          database.prepare("SELECT 1 FROM sqlite_master WHERE name='rolled_back'").get(),
        ).toBeUndefined();
      });
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });

  it("does not treat a damaged policy as an enabled provider", () => {
    const root = dataDir();
    mkdirSync(path.join(root, "codex-managed"), { mode: 0o700 });
    writeFileSync(path.join(root, "codex-managed/executions.sqlite"), "invalid db", {
      mode: 0o600,
    });
    expect(new ProviderPolicy(root, {}).disabledSessionProviders()).toEqual({
      antigravity: "session-unavailable",
      devin: "session-unavailable",
    });
  });

  it("retries a failed settings read after backoff without accidentally enabling a disabled provider", () => {
    vi.useFakeTimers();
    const root = dataDir();
    const directory = path.join(root, "codex-managed");
    const file = path.join(directory, "executions.sqlite");
    mkdirSync(directory, { mode: 0o700 });
    writeFileSync(file, "invalid db", { mode: 0o600 });
    const recovering = new ProviderPolicy(root, {});
    expect(recovering.isEnabled("antigravity")).toBe(false);
    rmSync(file);
    new ProviderPolicy(root, {}).change("devin", false, () => {});
    expect(recovering.isEnabled("antigravity")).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(recovering.isEnabled("antigravity")).toBe(true);
    expect(recovering.isEnabled("devin")).toBe(false);
  });

  it("gates registered controls but preserves resident turns for shutdown", () => {
    const policy = new ProviderPolicy(dataDir(), {});
    const providers = {
      antigravity: { agent: "antigravity" },
      devin: { agent: "devin", runningSessionIds: () => ["resident"] },
    } as SessionProviders;
    const registry = new SessionProviderRegistry(providers, (id) => policy.isEnabled(id));
    expect(registry.get("antigravity")).toBe(providers.antigravity);
    expect(registry.require("devin")).toBe(providers.devin);
    policy.change("antigravity", false, () => {});
    policy.change("devin", false, () => {});
    expect(registry.get("antigravity")).toBeUndefined();
    expect(registry.typed("devin")).toBeUndefined();
    expect(registry.creatable("devin")).toBeUndefined();
    expect(registry.runningSessionIds()).toEqual(new Set(["resident"]));
  });
});

describe("local Provider policy settings", () => {
  it("projects changes under the existing access capability and preserves the last result on read failure", async () => {
    const policy = new ProviderPolicy(dataDir(), {});
    const nativeGate = { antigravity: "antigravity-acp-disabled" };
    const request = vi.fn(async () => ({ status: "ok", providers: policy.rows() }));
    const read = disabledSessionProviderReader({
      disabledSessionProviders: nativeGate,
      historyRequest: request,
    });
    expect(await read()).toEqual(nativeGate);
    policy.change("devin", false, () => {});
    policy.change("antigravity", false, () => {});
    const disabled = { antigravity: "session-unavailable", devin: "session-unavailable" };
    expect(await read()).toEqual(disabled);
    request.mockRejectedValueOnce(new Error("read failed"));
    expect(await read()).toEqual(disabled);
    policy.change("devin", true, () => {});
    policy.change("antigravity", true, () => {});
    expect(await read()).toEqual(nativeGate);
  });
  it("returns five rows with two writable values and gives an environment override priority", () => {
    const root = dataDir();
    new ProviderPolicy(root, {}).change("devin", false, () => {});
    const policy = new ProviderPolicy(root, {
      AGENTKIB_DISABLED_SESSION_PROVIDERS: "antigravity,codex",
    });
    const control = new ProviderPolicyControl(root, policy, {
      capture: vi.fn(),
      park: vi.fn(),
      committed: vi.fn(),
    });
    expect(control.request({ action: "status" })).toEqual({
      status: "ok",
      providers: [
        {
          agent: "codex",
          savedEnabled: true,
          enabled: true,
          canChange: false,
          forcedOff: false,
          revision: 0,
        },
        {
          agent: "claude-code",
          savedEnabled: true,
          enabled: true,
          canChange: false,
          forcedOff: false,
          revision: 0,
        },
        {
          agent: "deepseek-harness",
          savedEnabled: true,
          enabled: true,
          canChange: false,
          forcedOff: false,
          revision: 0,
        },
        {
          agent: "devin",
          savedEnabled: false,
          enabled: false,
          canChange: true,
          forcedOff: false,
          revision: 1,
        },
        {
          agent: "antigravity",
          savedEnabled: true,
          enabled: false,
          canChange: false,
          forcedOff: true,
          revision: 0,
        },
      ],
    });
    expect(
      control.request({ action: "change", agent: "codex", enabled: false, expectedRevision: 0 })
        .status,
    ).toBe("stale");
    expect(
      control.request({
        action: "change",
        agent: "antigravity",
        enabled: true,
        expectedRevision: 0,
      }).status,
    ).toBe("stale");
    expect(() => providerPolicyRequest({ action: "status", confirmed: true })).toThrow();
  });

  it("binds confirmation to the runtime, version, and undisplayed identities", () => {
    const root = dataDir();
    const policy = new ProviderPolicy(root, {});
    const active = new Map([
      ["a", "a1"],
      ["b", "b1"],
      ["c", "c1"],
      ["d", "d1"],
    ]);
    const work = {
      capture: () => captureProviderWork(undefined, "devin", () => null, active),
      park: vi.fn(),
      committed: vi.fn(),
    };
    const control = new ProviderPolicyControl(root, policy, work);
    const change = {
      action: "change",
      agent: "devin",
      enabled: false,
      expectedRevision: 0,
    } as const;
    const before = control.request(change);
    expect(before).toMatchObject({
      status: "confirmation-required",
      impact: {
        total: 4,
        objects: [
          { id: "a", kind: "running" },
          { id: "b", kind: "running" },
          { id: "c", kind: "running" },
        ],
      },
    });
    if (before.status !== "confirmation-required") throw new Error("missing confirmation");
    const confirm = { ...change, confirmationToken: before.impact.confirmationToken };
    expect(new ProviderPolicyControl(root, policy, work).request(confirm).status).toBe(
      "confirmation-required",
    );
    active.set("d", "d2");
    const after = control.request(confirm);
    expect(after.status).toBe("confirmation-required");
    expect(policy.isEnabled("devin")).toBe(true);
    expect(work.park).not.toHaveBeenCalled();
    if (after.status !== "confirmation-required") throw new Error("missing confirmation");
    expect(
      control.request({ ...confirm, confirmationToken: after.impact.confirmationToken }).status,
    ).toBe("ok");
    expect(work.park).toHaveBeenCalledTimes(1);
    expect(work.committed).toHaveBeenCalledExactlyOnceWith("devin", false);
    expect(control.request({ ...change, enabled: true }).status).toBe("stale");
    expect(new ProviderPolicy(root, {}).isEnabled("devin")).toBe(false);
  });

  it("parks owner delegation, admitted queues, holds and old report IDs in the policy transaction", () => {
    const root = dataDir();
    const visited = new Map([
      ["lead", { agent: "devin", title: "Lead", workspace_id: "ws" }],
      ["worker", { agent: "devin", title: "Worker", workspace_id: "ws" }],
      ["other", { agent: "antigravity", title: "Other", workspace_id: "ws" }],
    ]);
    const session = (id: string) => visited.get(id);
    const database = openManagedLedger(root, true)!;
    database.exec(
      "CREATE TABLE orchestration_leads (session_id TEXT PRIMARY KEY, record TEXT); CREATE TABLE claude_host_states (session_id TEXT PRIMARY KEY, record TEXT); CREATE TABLE managed_usage_limits (session_id TEXT PRIMARY KEY, record TEXT);",
    );
    const queue = [
      { id: "a", requestId: "req-a", status: "dispatched" },
      { id: "b", requestId: "req-b", status: "claimed" },
      { id: "c", requestId: "req-c", status: "pending" },
    ];
    try {
      for (const id of ["worker", "other"]) {
        database
          .prepare("INSERT INTO claude_host_states VALUES (?,?)")
          .run(
            `serial-session-queue:${id}:key`,
            JSON.stringify({ revision: 1, paused: false, work: queue }),
          );
        database
          .prepare("INSERT INTO managed_usage_limits VALUES (?,?)")
          .run(id, JSON.stringify({ continueAt: 5_000, resetsAt: 4_000 }));
      }
      for (const id of ["lead", "other"]) {
        database.prepare("INSERT INTO orchestration_leads VALUES (?,?)").run(
          id,
          JSON.stringify({
            sessionId: id,
            revision: 4,
            paused: true,
            reason: "user-paused",
            resumeOnMessage: true,
            lanes: id === "other" ? [{ id: "lane", sessionId: "worker", agent: "devin" }] : [],
            pendingReports: [],
            reportDeliveries:
              id === "other"
                ? [
                    {
                      reportId: "original-receipt",
                      sourceLaneIds: ["lane"],
                      text: "old report",
                      attempted: true,
                    },
                    { reportId: "unrelated", text: "other work" },
                  ]
                : [],
          }),
        );
      }
    } finally {
      database.close();
    }
    const policy = new ProviderPolicy(root, {});
    policy.change("devin", false, (db) => parkProviderWork(db, "devin", session));
    new ProviderPolicy(root, {}).change("devin", true, () => {});
    const forced = new ProviderPolicy(root, { AGENTKIB_DISABLED_SESSION_PROVIDERS: "devin" });
    forced.parkForced((db) => parkProviderWork(db, "devin", session));
    const reopened = openManagedLedger(root)!;
    try {
      const read = (table: string, id: string) =>
        JSON.parse(
          String(
            reopened.prepare(`SELECT record FROM ${table} WHERE session_id=?`).get(id)?.record,
          ),
        );
      const lead = read("orchestration_leads", "lead");
      expect(lead).toMatchObject({ paused: true, reason: "user-paused", revision: 5 });
      expect(lead).not.toHaveProperty("resumeOnMessage");
      const other: Lead = read("orchestration_leads", "other");
      expect(other.reportDeliveries?.map(({ reportId }) => reportId)).toEqual(["unrelated"]);
      expect(other.providerParkedReports).toMatchObject([
        { reportId: "original-receipt", attempted: true },
      ]);
      restoreParkedProviderReports(other, () => false);
      expect(other.providerParkedReports).toHaveLength(1);
      restoreParkedProviderReports(other, () => true);
      expect(other.reportDeliveries?.map(({ reportId }) => reportId)).toEqual([
        "original-receipt",
        "unrelated",
      ]);
      expect(other.providerParkedReports).toBeUndefined();
      expect(read("claude_host_states", "serial-session-queue:worker:key")).toMatchObject({
        paused: true,
        reason: "user-paused",
        revision: 2,
        work: [queue[0], { ...queue[1], status: "pending" }, queue[2]],
      });
      expect(read("claude_host_states", "serial-session-queue:other:key").work).toEqual(queue);
      expect(read("managed_usage_limits", "worker")).toEqual({
        continueAt: null,
        manual: "cancelled",
        resetsAt: 4_000,
      });
      expect(read("managed_usage_limits", "other")).toEqual({ continueAt: 5_000, resetsAt: 4_000 });
    } finally {
      reopened.close();
    }
  });

  it("rolls back activation and report parking on a failed startup or commit, then retains only verifiably unsent reports for explicit recovery", () => {
    const root = dataDir();
    const session = (id: string) => ({
      agent: id === "lead" ? "antigravity" : "codex",
      title: null,
      workspace_id: "ws",
    });
    const mixed = {
      reportId: "mixed",
      text: "Original mixed batch",
      sourceLaneIds: ["agy", "other"],
    };
    const reports = [
      { reportId: "accepted", text: "Already sent", sourceLaneIds: ["agy"], attempted: true },
      {
        reportId: "unknown",
        text: "With unknown outcome",
        sourceLaneIds: ["agy"],
        attempted: true,
      },
      mixed,
    ];
    const original = {
      sessionId: "lead",
      createdAt: "legacy-lead",
      revision: 4,
      reason: "user-paused",
      paused: true,
      resumeOnMessage: true,
      deviceId: "device-a",
      lanes: [
        { id: "agy", agent: "antigravity", sessionId: "worker" },
        { id: "other", agent: "codex", sessionId: "other-worker" },
      ],
      pendingReports: [],
      reportDeliveries: reports,
    };
    const db = openManagedLedger(root, true)!;
    try {
      db.exec("CREATE TABLE orchestration_leads (session_id TEXT PRIMARY KEY, record TEXT)");
      db.prepare("INSERT INTO orchestration_leads VALUES (?,?)").run(
        "lead",
        JSON.stringify(original),
      );
    } finally {
      db.close();
    }
    claimManagedCommand(root, "accepted", "lead", "legacy-report", "device-a", {
      operation: "send",
    });
    finishManagedCommand(root, "accepted", { accepted: true });
    const read = (): Lead => {
      const db = openManagedLedger(root)!;
      try {
        return JSON.parse(
          String(
            db.prepare("SELECT record FROM orchestration_leads WHERE session_id='lead'").get()
              ?.record,
          ),
        );
      } finally {
        db.close();
      }
    };
    const store = { sessions: { get: vi.fn(session) }, close: vi.fn() };
    initializeProviderWork(root, store, { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "0" });
    expect(store.sessions.get).not.toHaveBeenCalled();
    expect(read()).toEqual(original);
    const crash = openManagedLedger(root)!;
    try {
      crash.exec(
        `CREATE TRIGGER abort_activation BEFORE UPDATE ON orchestration_leads BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END;`,
      );
      expect(() =>
        initializeProviderWork(root, store, { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" }),
      ).toThrow("fixture interruption");
      expect(store.close).toHaveBeenCalledOnce();
      expect(read()).toEqual(original);
      expect(
        crash.prepare("SELECT 1 FROM sqlite_master WHERE name='provider_activation_work'").get(),
      ).toBeUndefined();
      crash.exec("DROP TRIGGER abort_activation");
      crash.exec(`
        CREATE TABLE fixture_parent(id INTEGER PRIMARY KEY);
        CREATE TABLE fixture_deferred(id INTEGER REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER fail_activation_commit AFTER UPDATE ON orchestration_leads
        BEGIN INSERT INTO fixture_deferred VALUES (1); END;
      `);
      expect(() => parkAntigravityActivationWork(root, session)).toThrow("FOREIGN KEY");
      expect(read()).toEqual(original);
      expect(crash.prepare("SELECT * FROM fixture_deferred").all()).toEqual([]);
      expect(
        crash.prepare("SELECT 1 FROM sqlite_master WHERE name='provider_activation_work'").get(),
      ).toBeUndefined();
      crash.exec("DROP TRIGGER fail_activation_commit");
    } finally {
      crash.close();
    }
    parkAntigravityActivationWork(root, session);
    const parked = read();
    expect(parked).toMatchObject({ paused: true, reason: "user-paused", reportDeliveries: [] });
    expect(parked).not.toHaveProperty("resumeOnMessage");
    expect(parked.providerParkedReports).toMatchObject([
      { reportId: "unknown", failure: { code: "legacy-outcome-unknown" } },
      mixed,
    ]);
    parkAntigravityActivationWork(root, session);
    expect(read()).toEqual(parked);
    restoreParkedProviderReports(parked, () => false);
    expect(parked.reportDeliveries).toEqual([]);
    restoreParkedProviderReports(parked, () => true);
    expect(parked.reportDeliveries).toEqual([mixed]);
    expect(parked.providerParkedReports?.map(({ reportId }) => reportId)).toEqual(["unknown"]);
    restoreParkedProviderReports(parked, () => true);
    expect(parked.reportDeliveries).toEqual([mixed]);
  });
});

it.each(["a-ok", "z-ok", "a-denied", "a-unknown", "z-completed", "a-wrong-id"])(
  "Decision Report %s",
  (kind) => {
    const root = dataDir();
    const session = (id: string) => ({
      agent: id === "lead" ? "antigravity" : "codex",
      title: null,
      workspace_id: "ws",
    });
    const mixed = {
      reportId: "mixed",
      text: "Original mixed batch",
      sourceLaneIds: ["agy", "other"],
    };
    const reports = [
      { reportId: "accepted", text: "Already sent", sourceLaneIds: ["agy"], attempted: true },
      {
        reportId: "unknown",
        text: "With unknown outcome",
        sourceLaneIds: ["agy"],
        attempted: true,
      },
      mixed,
    ];
    const original = {
      sessionId: "lead",
      createdAt: "legacy-lead",
      revision: 4,
      reason: "user-paused",
      paused: true,
      resumeOnMessage: true,
      deviceId: "device-a",
      lanes: [
        { id: "agy", agent: "antigravity", sessionId: "worker" },
        { id: "other", agent: "codex", sessionId: "other-worker" },
      ],
      pendingReports: [],
      reportDeliveries: reports,
    };
    const db = openManagedLedger(root, true)!;
    try {
      db.exec("CREATE TABLE orchestration_leads (session_id TEXT PRIMARY KEY, record TEXT)");
      db.prepare("INSERT INTO orchestration_leads VALUES (?,?)").run(
        "lead",
        JSON.stringify(original),
      );
    } finally {
      db.close();
    }

    const acceptance = kind.startsWith("a-");
    const evidence: Record<string, unknown> = { operation: "send" };
    if (kind === "a-denied") evidence.controlOutcome = "not-dispatched";
    if (kind === "a-unknown") evidence.controlOutcome = "unknown";
    if (kind === "z-completed") evidence.completionObserved = true;
    if (kind === "a-wrong-id") evidence.requestId = "other";
    claimManagedCommand(root, "accepted", "lead", "legacy-report", "device-a", evidence);
    finishManagedCommand(
      root,
      "accepted",
      acceptance ? { accepted: true } : { accepted: false, controlOutcome: "not-dispatched" },
    );
    const read = (): Lead => {
      const db = openManagedLedger(root)!;
      try {
        return JSON.parse(
          String(
            db.prepare("SELECT record FROM orchestration_leads WHERE session_id='lead'").get()
              ?.record,
          ),
        );
      } finally {
        db.close();
      }
    };
    parkAntigravityActivationWork(root, session);
    const park = read();
    parkAntigravityActivationWork(root, session);
    const twice = read();
    expect(twice).toEqual(park);
    restoreParkedProviderReports(twice, () => true);
    const preserved = twice.providerParkedReports?.find((i) => i.reportId === "accepted");
    const replay = twice.reportDeliveries?.some((i) => i.reportId === "accepted");
    expect.soft(replay).toBe(kind === "z-ok");
    expect.soft(preserved?.text === reports[0].text).toBe(!kind.endsWith("-ok"));
  },
);
