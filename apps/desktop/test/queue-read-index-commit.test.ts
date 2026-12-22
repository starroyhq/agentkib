// @vitest-environment node
import { expect, it } from "vitest";
import { SessionStore, type NativeSession } from "../../../packages/backend/src/session-store";
import { BackendStore } from "../../../packages/backend/src/store";

function fixture(run: (sessions: SessionStore, notifyOrder: string[]) => void) {
  const store = new BackendStore(":memory:");
  try {
    const p = process.cwd();
    store.sql.run(
      "INSERT INTO workspaces(id, canonical_path, name, status, last_discovered_at) VALUES (?, ?, ?, 'healthy', 0)",
      "project",
      p,
      "Synthetic",
    );
    const notifyOrder: string[] = [];
    const sessions = new SessionStore(
      store.sql,
      () => p,
      () => {
        notifyOrder.push("attribution");
      },
      undefined,
      () => {
        expect(store.sql.database.isTransaction).toBe(false);
        notifyOrder.push("queue");
      },
    );
    run(sessions, notifyOrder);
  } finally {
    store.close();
  }
}

const native: NativeSession = {
  native_ref: "synthetic-native-ref",
  agent: "codex",
  title: "Synthetic conversation",
  created_at: null,
  updated_at: null,
  message_count: 0,
  git_branch: null,
  archived: false,
  sidechain: false,
  availability: "readable",
  origin: "interactive",
  cwd: process.cwd(),
};

it("signals the committed index projection and leaves unrelated metadata equal", () => {
  fixture((sessions, notifyOrder) => {
    const id = sessions.id("codex", native.native_ref);
    expect(sessions.queueReadFacts(id)).toBeNull();
    sessions.sync("project", "codex", [native]);
    const first = sessions.queueReadFacts(id);
    expect(first).toMatchObject({
      agent: "codex",
      nativeRef: native.native_ref,
      workspaceId: "project",
      archived: false,
      availability: "readable",
    });
    sessions.sync("project", "codex", [
      { ...native, title: "Edited", updated_at: "2026-01-01T01:00:00Z" },
      { ...native, native_ref: "unrelated" },
    ]);
    expect(sessions.queueReadFacts(id)).toEqual(first);
    sessions.sync("project", "codex", [{ ...native, archived: true }], false);
    expect(sessions.queueReadFacts(id)).toMatchObject({ archived: true });
    sessions.sync("project", "codex", [native], false);
    expect(sessions.queueReadFacts(id)).toEqual(first);
    sessions.sync("project", "codex", [], true, undefined, [id]);
    expect(sessions.queueReadFacts(id)).toMatchObject({ availability: "metadata-only" });
    sessions.forget([id]);
    expect(sessions.queueReadFacts(id)).toBeNull();
    expect(notifyOrder).toEqual([
      "queue",
      "queue",
      "queue",
      "queue",
      "queue",
      "attribution",
      "queue",
      "attribution",
    ]);
  });
});

it("publishes queue invalidation before legacy attribution and skips rolled back index updates", () => {
  fixture((sessions, notifyOrder) => {
    const id = sessions.id("codex", native.native_ref);
    sessions.sync("project", "codex", [native]);
    const sql = sessions.sql;
    sql.run(`CREATE TEMP TRIGGER abort_synthetic_archive BEFORE INSERT ON conversation_sessions
      WHEN NEW.archived=1 BEGIN SELECT RAISE(ABORT,'synthetic rollback'); END`);
    expect(() => sessions.sync("project", "codex", [{ ...native, archived: true }])).toThrow(
      "synthetic rollback",
    );
    expect(sessions.queueReadFacts(id)).toMatchObject({ archived: false });
    expect(notifyOrder).toEqual(["queue"]);
    sessions.clear("project");
    expect(sessions.queueReadFacts(id)).toBeNull();
    expect(notifyOrder).toEqual(["queue", "queue", "attribution"]);
  });
});
