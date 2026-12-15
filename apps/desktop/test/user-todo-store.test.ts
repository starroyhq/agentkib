// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REMOTE_USER_TODO_CONTRACT } from "@agentkib/runtime-protocol";
import {
  dispatchManagedCommand,
  finishManagedCommand,
  openManagedLedger,
  prepareManagedCommandInTransaction,
} from "../../../packages/backend/src/managed-ledger";
import { readUserTodoDeliveryReceipt } from "../../../packages/backend/src/orchestration/user-todo-delivery-receipt";
import { projectUserTodoSummary } from "../../../packages/backend/src/orchestration/user-todo-projection";
import { userTodoRequestId } from "../../../packages/backend/src/orchestration/user-todo-request-id";
import { UserTodoStore } from "../../../packages/backend/src/orchestration/user-todo-store";

const origin = {
  leadSessionId: "lead",
  leadCreatedAt: "2026-12-04T01:00:00Z",
  turnId: "turn",
  onBehalfOf: { label: "Reviewer", sessionId: "worker" },
};

function input(workspaceId: string) {
  return {
    workspaceId,
    origin,
    kind: "action" as const,
    title: "Check the build",
    body: "Review the output on the signing machine.",
    urgency: "normal" as const,
  };
}

describe("user todo ledger", () => {
  let root: string;
  let store: UserTodoStore;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "agentkib-user-todo-"));
    store = new UserTodoStore(root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("leaves an older ledger readable without installing a schema on reads", () => {
    const database = openManagedLedger(root, true)!;
    try {
      expect(store.active(["workspace"])).toEqual([]);
      expect(store.get({ workspaceId: "workspace", id: "missing" })).toBeUndefined();
      expect(
        database.prepare("SELECT name FROM sqlite_schema WHERE name='user_todos'").get(),
      ).toBeUndefined();
      const created = store.write((writes) => writes.create(input("workspace")));
      expect(store.get(created)).toEqual(created);
      expect(database.prepare("SELECT count(*) AS count FROM user_todos").get()).toMatchObject({
        count: 1,
      });
    } finally {
      database.close();
    }
  });

  it("allocates numbers per workspace across independent writers and fences revisions", () => {
    const first = store.write((writes) => writes.create(input("one")));
    const other = new UserTodoStore(root);
    const second = other.write((writes) => writes.create(input("one")));
    const unrelated = other.write((writes) => writes.create(input("two")));
    expect([first.number, second.number, unrelated.number]).toEqual([1, 2, 1]);
    const updated = other.write((writes) =>
      writes.update(first, first.revision, { deferred: true }),
    );
    expect(updated).toMatchObject({ revision: 2, number: 1, deferred: true });
    expect(
      store.write((writes) => writes.update(first, first.revision, { deferred: false })),
    ).toBeUndefined();
    const wrongWorkspace = { id: first.id, workspaceId: unrelated.workspaceId };
    expect(store.get(wrongWorkspace)).toBeUndefined();
    expect(
      other.write((writes) => writes.update(wrongWorkspace, 2, { deferred: false })),
    ).toBeUndefined();
    expect(store.active(["one", "one"])).toEqual([second, updated]);
    expect(store.active(["two"])).toEqual([unrelated]);
  });

  it("round-trips newer stored fields without admitting them to the closed todo contract", () => {
    const saved = store.write((writes) => {
      const original = writes.create({
        ...input("workspace"),
        kind: "decision",
        options: [
          { id: "a", label: "First", detail: "Public detail", ...{ internalOption: "private" } },
          { id: "b", label: "Second" },
        ],
        recommended: {
          optionId: "a",
          reason: "Public reason",
          ...{ internalRecommendation: "private" },
        },
        ...{ futureInternal: { value: "private" } },
      });
      return writes.update(original, original.revision, {
        state: "done",
        choice: { optionId: "a", ...{ internalChoice: "private" } },
        delivery: { state: "accepted", queued: true, ...{ internalDelivery: "private" } },
        blockingNoticeIssued: true,
        reply: { bootId: "boot", deviceId: "device", requestId: "private-request" },
        closedBy: "user",
        closedAt: "2026-12-04T01:01:00Z",
      })!;
    });
    const reopened = new UserTodoStore(root);
    const record = reopened.get(saved)!;
    expect(record).toMatchObject({
      futureInternal: { value: "private" },
      blockingNoticeIssued: true,
      reply: { requestId: "private-request" },
    });
    expect(
      projectUserTodoSummary(
        [record],
        () => "active",
        () => true,
      ),
    ).toStrictEqual({
      count: 0,
      entries: [
        {
          id: saved.id,
          workspaceId: saved.workspaceId,
          number: 1,
          revision: 2,
          kind: "decision",
          title: saved.title,
          body: saved.body,
          urgency: "normal",
          source: {
            state: "active",
            sessionId: "lead",
            turnId: "turn",
            onBehalfOf: { label: "Reviewer", sessionId: "worker" },
          },
          state: "done",
          deferred: false,
          options: [
            { id: "a", label: "First", detail: "Public detail" },
            { id: "b", label: "Second" },
          ],
          recommended: { optionId: "a", reason: "Public reason" },
          choice: { optionId: "a" },
          delivery: { state: "accepted", queued: true },
          closedBy: "user",
          createdAt: saved.createdAt,
          updatedAt: saved.updatedAt,
          closedAt: "2026-12-04T01:01:00Z",
        },
      ],
    });
    expect(reopened.get(saved)).toEqual(record);
  });

  it("projects every published field of a fully populated todo", () => {
    const saved = store.write((writes) => {
      const original = writes.create({
        ...input("workspace"),
        kind: "decision",
        urgency: "blocking",
        leadNote: "Lead note",
        blocks: "Release",
        options: [
          { id: "a", label: "First", detail: "Public detail" },
          { id: "b", label: "Second" },
        ],
        recommended: { optionId: "a", reason: "Public reason" },
      });
      return writes.update(original, original.revision, {
        state: "done",
        choice: { text: "Custom answer" },
        delivery: { state: "accepted", queued: true },
        closedBy: "user",
        closedAt: "2026-12-04T01:01:00Z",
      })!;
    });
    const [entry] = projectUserTodoSummary(
      [new UserTodoStore(root).get(saved)!],
      () => "active",
      () => true,
    ).entries;
    expect(entry).toMatchObject({ blocks: "Release", choice: { text: "Custom answer" } });
    expect(Object.keys(entry!).sort()).toEqual(
      Object.keys(REMOTE_USER_TODO_CONTRACT.schema.$defs.UserTodoEntry.properties).sort(),
    );
  });

  it("rolls back the todo and its command receipt together", () => {
    const requestId = "55cb9652-56b5-4674-a555-e0b970d4cb83";
    expect(() =>
      store.write((writes, database) => {
        writes.create(input("workspace"));
        prepareManagedCommandInTransaction(database, requestId, "lead", "fixture", "device", {
          operation: "user-todo",
        });
        throw new Error("fixture commit aborted");
      }),
    ).toThrow("fixture commit aborted");
    expect(store.active(["workspace"])).toEqual([]);
    const database = openManagedLedger(root)!;
    try {
      expect(
        database.prepare("SELECT 1 FROM managed_commands WHERE request_id=?").get(requestId),
      ).toBeUndefined();
    } finally {
      database.close();
    }
    expect(store.write((writes) => writes.create(input("workspace"))).number).toBe(1);
  });

  it("keeps decisions and authorizations past 90 days and trims the oldest close above 500", () => {
    const workspaceId = "workspace";
    const older = "2026-01-01T00:00:00.000Z";
    const closedAt = "2026-01-02T00:00:00.000Z";
    const now = new Date("2026-05-01T00:00:00.000Z");
    const archive = () =>
      store.history(workspaceId, undefined, undefined, Number.MAX_SAFE_INTEGER, 501);
    const kept = store.write((writes) => {
      const items = Array.from({ length: 500 }, (_, index) => {
        const item = writes.create(
          { ...input(workspaceId), kind: index % 2 ? "authorize" : "decision" },
          older,
        );
        return writes.update(item, item.revision, { state: "done", closedAt }, closedAt)!;
      });
      writes.prune(workspaceId, now);
      return items;
    });
    expect(archive().map(({ id }) => id)).toEqual(kept.map(({ id }) => id).reverse());

    const expired = store.write((writes) => {
      const item = writes.create({ ...input(workspaceId), kind: "authorize" }, older);
      const closed = writes.update(item, item.revision, { state: "done", closedAt: older }, older)!;
      writes.prune(workspaceId, now);
      return closed;
    });
    expect(expired.number).toBe(501);
    expect(store.get(expired)).toBeUndefined();
    expect(store.find(expired.id, [workspaceId])).toBeUndefined();
    expect(archive()).toHaveLength(500);
    expect(archive().at(-1)?.id).toBe(kept[0]?.id);
    expect(
      new UserTodoStore(root).write((writes) => writes.create(input(workspaceId))).number,
    ).toBe(502);
  });

  it("uses the stale timestamp for entries without closedAt at the 90-day boundary", () => {
    const workspaceId = "workspace";
    const atCutoff = "2026-01-01T00:00:00.000Z";
    const pastCutoff = "2025-12-31T23:59:59.999Z";
    const [recent, expired] = store.write((writes) => {
      const entries = [atCutoff, pastCutoff].map((at) => {
        const item = writes.create(input(workspaceId), pastCutoff);
        return writes.update(item, item.revision, { state: "stale" }, at)!;
      });
      writes.prune(workspaceId, new Date("2026-04-01T00:00:00.000Z"));
      return entries;
    });
    expect(store.get(recent!)).toBeDefined();
    expect(store.get(expired!)).toBeUndefined();
    expect(store.history(workspaceId, undefined, undefined, Number.MAX_SAFE_INTEGER, 10)).toEqual([
      recent,
    ]);
  });

  it.each(["send", "queue-add"] as const)(
    "only recognizes a durable receipt for the exact %s, session and device",
    (operation) => {
      const binding = {
        requestId: "55cb9652-56b5-4674-a555-e0b970d4cb83",
        sessionId: "lead",
        deviceId: "device",
        operation,
      };
      const { requestId, sessionId, deviceId } = binding;
      const read = () => readUserTodoDeliveryReceipt(root, binding);
      expect(read()).toBeUndefined();
      store.write((_writes, database) =>
        prepareManagedCommandInTransaction(database, requestId, sessionId, "input", deviceId, {
          operation,
        }),
      );
      expect(read()).toEqual({ state: "unknown" });
      dispatchManagedCommand(root, requestId);
      expect(read()).toEqual({ state: "unknown" });
      finishManagedCommand(root, requestId, { accepted: true, controlOutcome: "accepted" });
      expect(read()).toEqual({
        state: "accepted",
        ...(operation === "queue-add" && { queued: true }),
      });
      for (const mismatch of [
        { requestId: "55cb9652-56b5-4674-a555-e0b970d4cb84" },
        { sessionId: "other-session" },
        { deviceId: "other-device" },
        { operation: operation === "send" ? "queue-add" : "send" } as const,
      ])
        expect(readUserTodoDeliveryReceipt(root, { ...binding, ...mismatch })).toBeUndefined();
      finishManagedCommand(root, requestId, { accepted: false, controlOutcome: "unknown" });
      expect(read()).toEqual({ state: "unknown" });
      finishManagedCommand(root, requestId, {
        accepted: false,
        controlOutcome: "not-dispatched",
        reason: "session-busy",
      });
      expect(read()).toEqual({ state: "not-dispatched", reason: "session-busy" });
    },
  );

  it("does not settle ambiguous success receipts without an explicit outcome", () => {
    const binding = {
      requestId: "55cb9652-56b5-4674-a555-e0b970d4cb83",
      sessionId: "lead",
      deviceId: "device",
      operation: "send" as const,
    };
    const { requestId, sessionId, deviceId, operation } = binding;
    const runtimeBootId = "fixture-runtime-\u{1f680}";
    const ack = { accepted: true, completed: false, requestId, sessionId, runtimeBootId };
    store.write((_writes, database) =>
      prepareManagedCommandInTransaction(database, requestId, sessionId, "input", deviceId, {
        operation,
        runtimeBootId,
      }),
    );
    expect(readUserTodoDeliveryReceipt(root, binding)).toEqual({ state: "unknown" });
    dispatchManagedCommand(root, requestId);
    expect(readUserTodoDeliveryReceipt(root, binding)).toEqual({ state: "unknown" });
    for (const mismatch of [
      { controlOutcome: "unknown" },
      { controlOutcome: null },
      { reason: "control-outcome-unconfirmed" },
      { queuedSubmission: { id: "queued-item" } },
      { accepted: false },
      { completed: undefined },
      { requestId: undefined },
      { requestId: "different-request" },
      { sessionId: "different-session" },
      { runtimeBootId: "different-runtime" },
    ]) {
      finishManagedCommand(root, requestId, { ...ack, ...mismatch });
      expect(readUserTodoDeliveryReceipt(root, binding)).toEqual({ state: "unknown" });
    }
    finishManagedCommand(root, requestId, ack);
    expect(readUserTodoDeliveryReceipt(root, binding)).toEqual({ state: "accepted" });
    finishManagedCommand(root, requestId, { ...ack, deviceId, operation, status: "sent" });
    expect(readUserTodoDeliveryReceipt(root, binding)).toEqual({ state: "accepted" });
  });

  it("requires an explicit outcome for a bound queue-add receipt without a queued submission", () => {
    const binding = {
      requestId: "d5d38e38-fa88-49ec-905b-7ae357ff7969",
      sessionId: "lead",
      deviceId: "device",
      operation: "queue-add" as const,
    };
    const { requestId, sessionId, deviceId, operation } = binding;
    const runtimeBootId = "fixture-runtime";
    store.write((_writes, database) =>
      prepareManagedCommandInTransaction(database, requestId, sessionId, "input", deviceId, {
        operation,
        runtimeBootId,
      }),
    );
    finishManagedCommand(root, requestId, {
      accepted: true,
      completed: false,
      requestId,
      sessionId,
      runtimeBootId,
      operation,
    });
    expect(readUserTodoDeliveryReceipt(root, binding)).toEqual({ state: "unknown" });
  });

  it("counts active actions and projects source links only where they are readable", () => {
    const open = store.write((writes) => writes.create(input("workspace")));
    store.write((writes) => {
      const deferred = writes.create(input("workspace"));
      writes.update(deferred, deferred.revision, { deferred: true });
      const chosen = writes.create(input("workspace"));
      writes.update(chosen, chosen.revision, { state: "chosen" });
      const done = writes.create(input("workspace"));
      writes.update(done, done.revision, { state: "done" });
    });
    const rows = store.active(["workspace"]);
    const projection = projectUserTodoSummary(
      rows,
      () => "released",
      (id) => id === "worker",
    );
    expect(projection.count).toBe(1);
    expect(projection.entries.map(({ id, state, deferred }) => [id, state, deferred])).toEqual([
      [rows[0]!.id, "chosen", false],
      [rows[1]!.id, "open", true],
      [open.id, "open", false],
    ]);
    const entry = projection.entries.at(-1);
    expect(entry).not.toHaveProperty("origin");
    expect(entry?.source).toEqual({ state: "released", onBehalfOf: origin.onBehalfOf });
    expect(
      projectUserTodoSummary(
        [open],
        () => "deleted",
        () => true,
      ).entries[0]?.source,
    ).toEqual({ state: "deleted", onBehalfOf: origin.onBehalfOf });
    expect(
      projectUserTodoSummary(
        [open],
        () => "active",
        (id) => id === "lead",
      ).entries[0]?.source,
    ).toEqual({
      state: "active",
      sessionId: "lead",
      turnId: "turn",
      onBehalfOf: { label: "Reviewer" },
    });
  });
});

it("derives stable, distinct UUIDs for action receipts and send receipts", () => {
  const callerId = "55cb9652-56b5-4674-a555-e0b970d4cb83";
  const action = userTodoRequestId("action", "todo", callerId);
  const reply = userTodoRequestId("reply", "todo", callerId);
  expect(action).toBe(userTodoRequestId("action", "todo", callerId));
  expect(reply).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(new Set([action, reply, callerId]).size).toBe(3);
  expect(userTodoRequestId("reply", "another-todo", callerId)).not.toBe(reply);
  expect(userTodoRequestId("reply", "todo", "55cb9652-56b5-4674-a555-e0b970d4cb84")).not.toBe(
    reply,
  );
});
