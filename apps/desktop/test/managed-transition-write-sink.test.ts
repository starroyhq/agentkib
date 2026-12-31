// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import {
  LeadRegistry,
  defaultLeadScope,
  type Lead,
} from "../../../packages/backend/src/orchestration-registry";
import {
  registerManagedCommitter,
  registerManagedRecordGuard,
} from "../../../packages/backend/src/managed/transition-write-sink";
import { seedLeadFixture } from "./fixtures/seed-lead-fixture";
import { mutateLeadReport } from "../../../packages/backend/src/orchestration/lead-report-commit";
import { ClaudeHostStateStore } from "../../../packages/backend/src/agents/claude/claude-host-state";
import { freshClaudeHostState } from "../../../packages/backend/src/agents/claude/claude-host-state-record";
import {
  beginManagedLedgerWrite,
  openManagedLedger,
} from "../../../packages/backend/src/managed-ledger";
import {
  captureManagedWriteEpoch,
  requireManagedWriteOnCommit,
  stageEffectPermission,
} from "../../../packages/backend/src/managed/managed-write-epoch";
import {
  beginQueueStoreCommit,
  queueCommandIntent,
} from "../../../packages/backend/src/sessions/queue-store-commit";
import { SerialQueueReservations } from "../../../packages/backend/src/sessions/serial-queue-reservation";
import { serialQueueKey } from "../../../packages/backend/src/sessions/serial-queue-requests";
import { SerialSessionQueue } from "../../../packages/backend/src/sessions/serial-session-queue";
import { randomUUID } from "node:crypto";
import { seedSerialQueueFixture } from "./fixtures/seed-serial-queue-fixture";

const temporary: string[] = [];
function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), "agentkib-managed-write-"));
  temporary.push(root);
  return root;
}
afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true });
});

function reportFixture() {
  const root = fixtureRoot();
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
    lead.reportDeliveries = [{ reportId: "draft", text: "retained draft" }];
  });
  const reread = () => new LeadRegistry(root, "boot").get(sessionId)!;
  return { registry, sessionId, reread };
}

const discard = (reports: NonNullable<Lead["reportDeliveries"]>) => reports.splice(0, 1);
const changes: [string, (lead: Lead) => unknown][] = [
  ["direct field", (lead) => lead.reportDeliveries!.splice(0, 1)],
  ["helper argument", (lead) => discard(lead.reportDeliveries!)],
  [
    "computed field",
    (lead) => lead[["report", "Deliveries"].join("") as "reportDeliveries"]!.splice(0, 1),
  ],
  ["reflection", (lead) => Reflect.set(lead, "reportDeliveries", [])],
];

it.each(changes)(
  "rejects unpermitted report change through %s and preserves the stored draft",
  (_name, change) => {
    const { registry, sessionId, reread } = reportFixture();
    const original = reread();
    expect(() => registry.update(sessionId, change)).toThrow("managed-report-effect-required");
    expect(reread()).toEqual(original);
    registry.update(sessionId, (lead) => {
      lead.paused = false;
    });
    expect(reread()).toMatchObject({ paused: false, reportDeliveries: original.reportDeliveries });
  },
);

it("rejects an indirect SQL write through the managed callback even when an ordinary update is allowed", () => {
  const { registry, sessionId, reread } = reportFixture();
  const original = reread();
  registry.updateReports(sessionId, () => {});
  expect(() =>
    registry.updateReports(sessionId, (lead, _keys, database) => {
      const field = "reportDeliveries";
      const sql = ["UPDATE", "orchestration_leads", "SET record=? WHERE session_id=?"].join(" ");
      database.prepare(sql).run(JSON.stringify({ ...lead, [field]: [] }), sessionId);
    }),
  ).toThrow("managed-record-permit-required");
  expect(reread()).toMatchObject({
    reportDeliveries: original.reportDeliveries,
    revision: original.revision + 1,
  });
});

it.each([
  ["lead", true],
  ["lead", false],
  ["queue", true],
  ["queue", false],
] as const)(
  "installs the %s row guards after the writer lock (opened earlier %s)",
  (kind, early) => {
    const root = fixtureRoot();
    const connection = early ? openManagedLedger(root, true)! : undefined;
    const lead = kind === "lead";
    const key = lead ? "lead" : "serial-session-queue:native:workspace";
    const sql = lead
      ? "UPDATE orchestration_leads SET record='{}' WHERE session_id=?"
      : "UPDATE claude_host_states SET record='{}' WHERE session_id=?";
    const read = lead
      ? "SELECT record FROM orchestration_leads WHERE session_id=?"
      : "SELECT record FROM claude_host_states WHERE session_id=?";
    if (lead) {
      new LeadRegistry(root, "boot").create({
        sessionId: key,
        deviceId: "device",
        createdAt: new Date().toISOString(),
        scope: defaultLeadScope(["workspace"]),
        paused: false,
        reason: null,
      });
    } else {
      new ClaudeHostStateStore(root, "boot").update(key, () => {});
    }
    const database = connection ?? openManagedLedger(root)!;
    const original = database.prepare(read).get(key);
    expect(original?.record).toBeTypeOf("string");
    try {
      beginManagedLedgerWrite(database);
      expect(() => database.prepare(sql).run(key)).toThrow("managed-record-permit-required");
      database.exec("COMMIT");
    } finally {
      database.close();
    }
    const reopened = openManagedLedger(root)!;
    try {
      expect(reopened.prepare(read).get(key)).toEqual(original);
    } finally {
      reopened.close();
    }
  },
);

it("uses the physical queue committer for an ordinary Claude write and deletion", () => {
  const root = fixtureRoot();
  const store = new ClaudeHostStateStore(root, "boot");
  const sessionId = "claude-session";
  store.update(sessionId, (state) => {
    state.title = "ordinary Claude";
  });
  expect(store.peek(sessionId)).toMatchObject({ title: "ordinary Claude" });
  store.forget(sessionId);
  expect(store.peek(sessionId)).toBeNull();
});

it.each([
  "retain",
  "finish and restart",
  "rollback and restart",
  "rollback to savepoint",
  "prepared commit and restart",
  "savepoint-only outer",
  "batch commit and new savepoint",
])("bounds the write epoch to the exact transaction and savepoint: %s", (event) => {
  const database = openManagedLedger(fixtureRoot(), true)!;
  try {
    const begin = event === "savepoint-only outer" ? "SAVEPOINT outer_tx" : "BEGIN IMMEDIATE";
    database.exec(begin);
    const outside = captureManagedWriteEpoch(database);
    database.exec("SAVEPOINT inner_tx");
    const inside = captureManagedWriteEpoch(database);
    if (event === "retain") {
      database.prepare("SELECT '; COMMIT; BEGIN;'").get();
      database.exec(`CREATE TABLE change_log(value);
          CREATE TEMP TRIGGER history AFTER INSERT ON change_log BEGIN
            UPDATE change_log SET value=CASE WHEN value IS NULL THEN 'new' ELSE value END;
          END;`);
      database.exec("RELEASE inner_tx");
      expect(inside()).toBe(true);
      expect(outside()).toBe(true);
      return;
    }
    if (event === "rollback to savepoint") {
      database.exec("ROLLBACK TO inner_tx; RELEASE inner_tx");
      expect(inside()).toBe(false);
      expect(outside()).toBe(true);
      return;
    }
    if (event === "batch commit and new savepoint") {
      database.exec("COMMIT; SAVEPOINT replacement");
    } else {
      if (event === "prepared commit and restart") database.prepare("COMMIT").run();
      else if (event === "savepoint-only outer") database.exec("RELEASE outer_tx");
      else database.exec(event === "rollback and restart" ? "ROLLBACK" : "COMMIT");
      database.exec(begin);
    }
    expect(database.isTransaction).toBe(true);
    expect(inside()).toBe(false);
    expect(outside()).toBe(false);
    expect(captureManagedWriteEpoch(database)()).toBe(true);
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
});

it.each([
  ["COMMIT", "BEGIN IMMEDIATE", false],
  ["END", "BEGIN IMMEDIATE", true],
  ["RELEASE outer", "SAVEPOINT outer", false],
  ["RELEASE outer; SELECT 1", "SAVEPOINT outer", false],
] as const)(
  "checks surviving effects after ordinary validation at %s",
  (commit, begin, prepared) => {
    const database = openManagedLedger(fixtureRoot(), true)!;
    try {
      database.exec("CREATE TABLE local_effect (id INTEGER)");
      const finish = () => (prepared ? database.prepare(commit).run() : database.exec(commit));
      database.exec(begin);
      let current = true;
      stageEffectPermission(database, () => {
        if (!current) throw new Error("source-ended");
      });
      database.exec("SAVEPOINT inner");
      stageEffectPermission(database, () => {
        if (!current) throw new Error("discarded-source-ended");
      });
      database.exec("ROLLBACK TO inner; RELEASE inner");
      database.exec("INSERT INTO local_effect VALUES(1)");
      requireManagedWriteOnCommit(database, () => {
        current = false;
      });
      expect(finish).toThrow("source-ended");
      expect(database.isTransaction).toBe(true);
      database.exec("ROLLBACK");
      expect(database.prepare("SELECT * FROM local_effect").all()).toEqual([]);
      database.exec(begin);
      database.exec("SAVEPOINT inner");
      current = true;
      stageEffectPermission(database, () => {
        if (!current) throw new Error("discarded-source-ended");
      });
      database.exec("ROLLBACK TO inner; RELEASE inner");
      current = false;
      database.exec("INSERT INTO local_effect VALUES(2)");
      finish();
      expect(database.prepare("SELECT * FROM local_effect").all()).toEqual([{ id: 2 }]);
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
      database.close();
    }
  },
);

it.each([
  "same transaction",
  "savepoint released",
  "prior committed",
  "prior rolled back",
  "draft rolled back",
  "no revision advance",
  "wrong serialized version",
])("keeps a staged queue pause within its write boundary: %s", (event) => {
  const root = fixtureRoot();
  const key = "serial-session-queue:session:scope";
  const store = new ClaudeHostStateStore(root, "boot");
  store.update(key, () => {});
  const original = store.peek(key)!;
  const database = openManagedLedger(root)!;
  try {
    database.exec("BEGIN IMMEDIATE");
    const row = database
      .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
      .get(key)!;
    const state = structuredClone(original);
    const commit = beginQueueStoreCommit(database, key, String(row.record), state);
    database.exec("SAVEPOINT stage_pause");
    state.paused = true;
    state.reason = "user-paused";
    if (event !== "no revision advance") state.revision++;
    if (event === "wrong serialized version") Reflect.set(state, "version", 2);
    if (event === "no revision advance" || event === "wrong serialized version") {
      expect(() => commit.stage(state, { action: "pause" })).toThrow("control-outcome-unconfirmed");
      database.exec("COMMIT");
      expect(store.peek(key)).toEqual(original);
      return;
    }
    commit.stage(state, { action: "pause" });
    if (event === "draft rolled back") database.exec("ROLLBACK TO stage_pause");
    database.exec("RELEASE stage_pause");
    if (event === "prior committed" || event === "prior rolled back") {
      database.exec(event === "prior committed" ? "COMMIT" : "ROLLBACK");
      database.exec("BEGIN IMMEDIATE");
    }
    const applies = event === "same transaction" || event === "savepoint released";
    if (applies) expect(commit.commit()).toBe(true);
    else expect(() => commit.commit()).toThrow("control-outcome-unconfirmed");
    database.exec("COMMIT");
    const reopened = openManagedLedger(root)!;
    try {
      const stored = reopened
        .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
        .get(key);
      expect(JSON.parse(String(stored?.record))).toEqual(applies ? state : original);
    } finally {
      reopened.close();
    }
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
});

it.each([
  "normal",
  "reset revision",
  "cancel revision advance",
  "jump revision",
  "change version",
  "hide version from serialization",
  "hide revision from serialization",
  "inject a persisted field",
  "change ordinary Claude settings on a serial row",
])(
  "owns the serial queue revision and format independently of the update callback: %s",
  (change) => {
    const root = fixtureRoot();
    const key = "serial-session-queue:session:scope";
    const store = new ClaudeHostStateStore(root, "boot");
    store.update(key, () => {});
    store.update(key, () => {});
    const original = store.peek(key)!;
    const update = () =>
      store.update(key, (draft) => {
        if (change === "reset revision") draft.revision = 0;
        if (change === "cancel revision advance") draft.revision--;
        if (change === "jump revision") draft.revision++;
        if (change === "change version") Reflect.set(draft, "version", 2);
        if (change === "hide version from serialization")
          Object.defineProperty(draft, "version", { enumerable: false });
        if (change === "hide revision from serialization")
          Object.defineProperty(draft, "revision", { enumerable: false });
        if (change === "inject a persisted field") Reflect.set(draft, "foreignField", true);
        if (change === "change ordinary Claude settings on a serial row")
          draft.settings.model = "unrelated model";
      });
    if (change === "normal") update();
    else expect(update).toThrow("control-outcome-unconfirmed");
    const current = new ClaudeHostStateStore(root, "boot").peek(key)!;
    expect(current).toEqual({
      ...original,
      revision: original.revision + Number(change === "normal"),
    });
    store.update(key, () => {});
    expect(store.peek(key)).toMatchObject({ revision: current.revision + 1, version: 1 });
  },
);

it("starts a new serial row from the storage-owned initial record", () => {
  const root = fixtureRoot();
  const store = new ClaudeHostStateStore(root, "boot");
  const key = "serial-session-queue:session:scope";
  const otherKey = "serial-session-queue:session:other";
  store.update(otherKey, () => {});
  const database = openManagedLedger(root)!;
  try {
    database.exec("BEGIN IMMEDIATE");
    const empty = freshClaudeHostState("boot");
    expect(() =>
      beginQueueStoreCommit(database, key, undefined, { ...empty, title: "outside queue" }),
    ).toThrow("control-outcome-unconfirmed");
    const commit = beginQueueStoreCommit(database, key, undefined, empty);
    const after = { ...empty, paused: true, reason: "user-paused", revision: 1 };
    commit.stage(after, { action: "pause" });
    expect(commit.commit()).toBe(true);
    database.exec("COMMIT");
    const row = database
      .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
      .get(key);
    expect(JSON.parse(String(row?.record))).toEqual(after);
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
});

it("rejects an unsupported version read directly by the serial queue committer", () => {
  const root = fixtureRoot();
  const key = "serial-session-queue:session:scope";
  const store = new ClaudeHostStateStore(root, "boot");
  store.update(key, () => {});
  seedSerialQueueFixture(store, key, (state) => Reflect.set(state, "version", 2));
  const database = openManagedLedger(root)!;
  try {
    beginManagedLedgerWrite(database);
    const entry = database.prepare("SELECT record FROM claude_host_states WHERE session_id=?");
    const record = String(entry.get(key)?.record);
    expect(JSON.parse(record)).toMatchObject({ version: 2, revision: 2, paused: false });
    expect(() => beginQueueStoreCommit(database, key, record, JSON.parse(record))).toThrow(
      "control-outcome-unconfirmed",
    );
    expect(entry.get(key)?.record).toBe(record);
    database.exec("COMMIT");
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
});

async function queueFixture() {
  const root = fixtureRoot();
  const native = { agent: "antigravity", workspaceId: "workspace", nativeId: "native" } as const;
  const sessionId = "indexed-session";
  const queue = new SerialSessionQueue(
    root,
    "boot",
    () => native,
    async () => ({
      sessionId,
      status: "idle",
      workspaceId: native.workspaceId,
      revision: 4,
      runtimeBootId: "boot",
      queuedCount: 0,
      sendEnabled: true,
    }),
    async () => {
      throw new Error("no native send permitted in commit tests");
    },
    () => {},
  );
  const add = (text: string) =>
    queue.control({
      operation: "queue-add",
      requestId: randomUUID(),
      sessionId,
      deviceId: "device-a",
      expectedRevision: 4,
      runtimeBootId: "boot",
      experimentalEnabled: true,
      text,
    });
  expect(await add("First")).toMatchObject({ accepted: true });
  return { root, queue, sessionId, key: serialQueueKey(sessionId, native), add };
}

it.each([
  "same",
  "commit and reopen transaction",
  "rollback and reopen transaction",
  "roll back preparation savepoint",
])(
  "does not carry the same queue claim permit outside the original transaction: %s",
  async (event) => {
    const { root, queue, sessionId, key } = await queueFixture();
    const scope = queue.scope(sessionId)!;
    const original = queue.stateStore.peek(key)!;
    const database = openManagedLedger(root)!;
    try {
      database.exec("BEGIN IMMEDIATE; SAVEPOINT prepare_proof");
      const row = database
        .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
        .get(key)!;
      const state = structuredClone(original);
      const item = state.work[0]!;
      const request = {
        operation: "schedule-prepare" as const,
        sessionId,
        deviceId: item.deviceId,
        itemId: item.id,
        requestId: item.requestId,
        runtimeBootId: queue.bootId,
        expectedRevision: 4,
      };
      const permit = new SerialQueueReservations(queue.bootId).authorizePreparation(
        database,
        request,
        scope,
        item,
        state,
      );
      if (event === "commit and reopen transaction") database.exec("COMMIT; BEGIN IMMEDIATE");
      if (event === "rollback and reopen transaction") database.exec("ROLLBACK; BEGIN IMMEDIATE");
      if (event === "roll back preparation savepoint")
        database.exec("ROLLBACK TO prepare_proof; RELEASE prepare_proof");
      const commit = beginQueueStoreCommit(database, key, String(row.record), state);
      item.status = "claimed";
      state.revision++;
      const stage = () =>
        commit.stage(state, { action: "claim", itemId: item.id, request, permit });
      if (event === "same") {
        stage();
        expect(commit.commit()).toBe(true);
      } else expect(stage).toThrow("transition-permit-mismatch");
      database.exec("COMMIT");
      expect(queue.stateStore.peek(key)).toEqual(event === "same" ? state : original);
    } finally {
      if (database.isTransaction) database.exec("ROLLBACK");
      database.close();
    }
  },
);

it.each([
  "keep receipt",
  "release accepted savepoint",
  "retract after staging",
  "roll back accepted savepoint",
])("commits queue admission only while the original acceptance remains true: %s", async (event) => {
  const { root, queue, key, sessionId, add } = await queueFixture();
  expect(await add("Second")).toMatchObject({ accepted: true });
  const item = seedSerialQueueFixture(queue.stateStore, key, (state) => state.work.pop()!);
  const original = queue.stateStore.peek(key)!;
  const database = openManagedLedger(root)!;
  const origin = item.originRequestId!;
  try {
    database.exec("BEGIN IMMEDIATE");
    const read = database.prepare("SELECT phase,result FROM managed_commands WHERE request_id=?");
    const accept = read.get(origin)!;
    expect(accept.phase).toBe("resolved");
    const update = database.prepare(
      "UPDATE managed_commands SET phase=?,result=? WHERE request_id=?",
    );
    if (event.includes("savepoint")) {
      update.run("prepared", null, origin);
      database.exec("SAVEPOINT accept_later");
      update.run("resolved", accept.result ?? null, origin);
    }
    const row = database
      .prepare("SELECT record FROM claude_host_states WHERE session_id=?")
      .get(key)!;
    const state = structuredClone(original);
    const commit = beginQueueStoreCommit(database, key, String(row.record), state);
    state.work.push(item);
    state.revision++;
    commit.stage(
      state,
      queueCommandIntent(queue.scope(sessionId)!, {
        operation: "queue-add",
        requestId: origin,
        sessionId,
        deviceId: item.deviceId,
        runtimeBootId: queue.bootId,
        expectedRevision: 4,
        experimentalEnabled: true,
        text: item.input,
        serialQueueTarget: key,
      }),
    );
    if (event === "roll back accepted savepoint") database.exec("ROLLBACK TO accept_later");
    if (event.includes("savepoint")) database.exec("RELEASE accept_later");
    if (event === "retract after staging") update.run("prepared", null, origin);
    const applies = event === "keep receipt" || event === "release accepted savepoint";
    if (applies) expect(commit.commit()).toBe(true);
    else expect(() => commit.commit()).toThrow("control-outcome-unconfirmed");
    database.exec("COMMIT");
    expect(read.get(origin)?.phase).toBe(applies ? "resolved" : "prepared");
    expect(queue.stateStore.peek(key)).toEqual(applies ? state : original);
  } finally {
    if (database.isTransaction) database.exec("ROLLBACK");
    database.close();
  }
});

it.each(["settle", "park", "upgrade", "prune"])(
  "rejects clear through an unproved %s action",
  (action) => {
    const { registry, sessionId, reread } = reportFixture();
    const original = reread();
    expect(() =>
      registry.update(sessionId, (lead) => {
        Reflect.apply(mutateLeadReport, undefined, [
          lead,
          action,
          () => lead.reportDeliveries!.splice(0, 1),
        ]);
      }),
    ).toThrow("managed-report-effect-required");
    expect(reread()).toEqual(original);
  },
);

it("rejects a second table owner and raw writes while allowing unrelated Claude work", () => {
  const database = new DatabaseSync(":memory:");
  try {
    database.exec(`CREATE TABLE orchestration_leads(session_id TEXT PRIMARY KEY, record TEXT NOT NULL);
      INSERT INTO orchestration_leads VALUES ('one','before'),('other','before');
      CREATE TABLE claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL);
      INSERT INTO claude_host_states VALUES ('serial-session-queue:test:scope','before'),('independent','before');`);
    registerManagedRecordGuard(database);
    expect(() => registerManagedCommitter("orchestration_leads", () => true)).toThrow(
      "managed-record-committer-already-registered",
    );
    database.exec("BEGIN IMMEDIATE");
    expect(() => database.exec("DELETE FROM orchestration_leads WHERE session_id='one'")).toThrow(
      "managed-record-permit-required",
    );
    expect(() =>
      database.exec(
        "UPDATE claude_host_states SET record='after' WHERE session_id LIKE 'serial-%'",
      ),
    ).toThrow("managed-record-permit-required");
    expect(() =>
      database.exec("INSERT OR REPLACE INTO orchestration_leads VALUES ('one','after')"),
    ).toThrow("managed-record-permit-required");
    database.exec("UPDATE claude_host_states SET record='after' WHERE session_id='independent'");
    expect(
      database
        .prepare("SELECT record FROM claude_host_states WHERE session_id='independent'")
        .get(),
    ).toEqual({ record: "after" });
    expect(
      database.prepare("SELECT record FROM orchestration_leads ORDER BY session_id").all(),
    ).toEqual([{ record: "before" }, { record: "before" }]);
    database.exec("ROLLBACK");
  } finally {
    database.close();
  }
});
