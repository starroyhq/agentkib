// @vitest-environment node
import { tmpdir } from "node:os";
import path from "node:path";
import { SESSION_COLLECTIONS } from "@agentkib/runtime-protocol";
import { afterEach, expect, it, vi } from "vitest";
import type { NativeSession } from "../../../packages/backend/src/session-store";
import { BackendStore } from "../../../packages/backend/src/store";

const stores: BackendStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function fixture() {
  const attributionChanged = vi.fn();
  const registryChanged = vi.fn();
  const store = new BackendStore(":memory:", {
    onSessionAttributionChanged: attributionChanged,
    onWorkspaceRegistryChanged: registryChanged,
  });
  stores.push(store);
  for (const [id, location] of [
    ["first", "first"],
    ["second", "second"],
    ["nested", path.join("first", "nested")],
  ])
    store.sql.run(
      "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES (?,?,?,'healthy',0)",
      id!,
      path.join(tmpdir(), "agentkib-scope-attribution-fixture", location!),
      id!,
    );
  return { store, sessions: store.sessions, attributionChanged, registryChanged };
}

function native(nativeRef: string, agent: NativeSession["agent"] = "codex"): NativeSession {
  return {
    native_ref: nativeRef,
    agent,
    title: nativeRef,
    created_at: null,
    updated_at: null,
    message_count: 1,
    git_branch: null,
    archived: false,
    sidechain: false,
    availability: "readable",
    origin: "interactive",
  };
}

it("keeps the attribution version when a scan adds a new session or updates metadata", () => {
  const { sessions, attributionChanged, registryChanged } = fixture();
  sessions.sync("first", "codex", [native("existing")]);
  sessions.sync("first", "codex", [
    { ...native("existing"), title: "A later title" },
    native("new"),
  ]);
  sessions.sync("first", "codex", [{ ...native("existing"), message_count: 2 }], false);
  expect(sessions.list("first")).toHaveLength(2);
  expect(attributionChanged).not.toHaveBeenCalled();
  expect(registryChanged).not.toHaveBeenCalled();
});

it("versions the committed move of an existing row to another registered workspace", () => {
  const { store, sessions, attributionChanged } = fixture();
  const session = native("moving");
  const id = sessions.id(session.agent, session.native_ref);
  sessions.sync("first", "codex", [session]);
  attributionChanged.mockImplementation(() => {
    expect(store.sql.database.isTransaction).toBe(false);
    expect(sessions.get(id)?.workspace_id).toBe("second");
  });
  sessions.sync("second", "codex", [session], false);
  expect(attributionChanged).toHaveBeenCalledTimes(1);
});

it("does not version an enclosing scan that cannot take a nested workspace's row", () => {
  const { sessions, attributionChanged } = fixture();
  const session = native("nested");
  sessions.sync("nested", "codex", [session]);
  sessions.sync("first", "codex", [session], false);
  expect(sessions.get(sessions.id(session.agent, session.native_ref))?.workspace_id).toBe("nested");
  expect(attributionChanged).not.toHaveBeenCalled();
});

it.each(["full", "targeted", "retained"] as const)(
  "versions a %s scan deleting an existing row only once",
  (mode) => {
    const { sessions, attributionChanged } = fixture();
    const kept = native("kept");
    const removed = native("removed");
    const keptId = sessions.id(kept.agent, kept.native_ref);
    const removedId = sessions.id(removed.agent, removed.native_ref);
    sessions.sync("first", "codex", [kept, removed]);
    switch (mode) {
      case "full":
        sessions.sync("first", "codex", [kept]);
        break;
      case "targeted":
        sessions.sync("first", "codex", [kept], true, undefined, [], ["kept", "removed"]);
        break;
      case "retained":
        sessions.sync("first", "codex", [], true, undefined, [keptId]);
        break;
    }
    expect(sessions.get(keptId)?.workspace_id).toBe("first");
    expect(sessions.get(removedId)).toBeNull();
    expect(attributionChanged).toHaveBeenCalledTimes(1);
  },
);

it("versions an alias merge even when the batch carries no rows", () => {
  const { sessions, attributionChanged } = fixture();
  const session = native("alias", "open-claw");
  sessions.sync("second", session.agent, [session], false, { id: "second", aliases: [] });
  sessions.sync("first", session.agent, [], false, { id: "first", aliases: ["second"] });
  expect(sessions.get(sessions.id(session.agent, session.native_ref))?.workspace_id).toBe("first");
  expect(attributionChanged).toHaveBeenCalledTimes(1);
});

it("versions moves of the same session into and out of a collection", () => {
  const { sessions, attributionChanged } = fixture();
  const session = native("collection-move");
  const id = sessions.id(session.agent, session.native_ref);
  sessions.sync("first", "codex", [session]);
  sessions.sync(SESSION_COLLECTIONS.projectless, "codex", [session], false);
  expect(sessions.get(id)?.workspace_id).toBe(SESSION_COLLECTIONS.projectless);
  expect(attributionChanged).toHaveBeenCalledTimes(1);
  sessions.sync("first", "codex", [session], false);
  expect(sessions.get(id)?.workspace_id).toBe("first");
  expect(attributionChanged).toHaveBeenCalledTimes(2);
});

it("versions forgetting existing workspace and collection conversations together", () => {
  const { sessions, attributionChanged } = fixture();
  sessions.sync("first", "codex", [native("one")]);
  sessions.sync(SESSION_COLLECTIONS.projectless, "codex", [native("two")]);
  const ids = [sessions.id("codex", "one"), sessions.id("codex", "two")];
  sessions.forget(ids);
  sessions.forget(ids);
  expect(ids.map((id) => sessions.get(id))).toEqual([null, null]);
  expect(attributionChanged).toHaveBeenCalledTimes(1);
});

it("versions clearing existing conversations while leaving an empty clear to the registry", () => {
  const { sessions, attributionChanged } = fixture();
  sessions.sync("first", "codex", [native("one")]);
  sessions.sync(SESSION_COLLECTIONS.projectless, "codex", [native("two")]);
  sessions.clear("first");
  expect(attributionChanged).toHaveBeenCalledTimes(1);
  sessions.clear(null);
  sessions.clear(null);
  expect(attributionChanged).toHaveBeenCalledTimes(2);
});

it("reports workspace registration removal along with its cascaded session deletion", () => {
  const { store, sessions, attributionChanged, registryChanged } = fixture();
  sessions.sync("first", "codex", [native("one")]);
  registryChanged.mockImplementation(() => {
    expect(store.sql.database.isTransaction).toBe(false);
    expect(sessions.list("first")).toEqual([]);
  });
  store.workspaces.excludeWorkspace("first");
  expect(registryChanged.mock.calls).toEqual([[true]]);
  expect(attributionChanged).not.toHaveBeenCalled();
});

it("does not version a replacement that was rolled back", () => {
  const { store, sessions, attributionChanged } = fixture();
  sessions.sync("first", "codex", [native("existing")]);
  store.sql.run(`CREATE TEMP TRIGGER reject_replacement BEFORE INSERT ON conversation_sessions
    WHEN NEW.title='reject'
    BEGIN SELECT RAISE(ABORT, 'failed fixture insert'); END`);
  expect(() => sessions.sync("first", "codex", [native("reject")])).toThrow(
    "failed fixture insert",
  );
  expect(sessions.list("first").map(({ title }) => title)).toEqual(["existing"]);
  expect(attributionChanged).not.toHaveBeenCalled();
});
