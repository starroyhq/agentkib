// @vitest-environment node
import type { ScopeRegistry, ScopeWorkspace } from "@agentkib/runtime-protocol";
import { describe, expect, it, vi } from "vitest";
import { SessionCatalogStream } from "../../../packages/backend/src/session-catalog-stream";
import { catalogAliasOwners } from "../../../packages/backend/src/sessions/catalog-aliases";
import {
  projectCatalog,
  readScopedCatalog,
  requestScopedCatalog,
} from "../../../packages/backend/src/sessions/scoped-catalog";

const workspace = (id: string): ScopeWorkspace => ({ id, name: id, path: `/${id}` });
const session = (id: string, workspace_id: string, agent = "codex") => ({
  id,
  workspace_id,
  agent,
});

function registry(workspaces = [workspace("one"), workspace("two")]): ScopeRegistry {
  return {
    boot: "boot",
    registry: 1,
    attribution: 1,
    digest: "stamp",
    indexEnabled: true,
    workspaces,
  };
}

describe("catalog scope proofs", () => {
  it("retries with the current registration and filters a session that moved to a forbidden workspace", async () => {
    let snapshot = registry();
    const started = Promise.withResolvers<void>();
    const first = Promise.withResolvers<unknown>();
    const read = vi
      .fn()
      .mockImplementationOnce(() => {
        started.resolve();
        return first.promise;
      })
      .mockResolvedValueOnce({
        workspaces: snapshot.workspaces,
        sessions: [session("moving", "two")],
      });
    const pending = readScopedCatalog({ workspaces: ["one"] }, () => snapshot, read);
    await started.promise;
    snapshot = { ...snapshot, attribution: 2, registry: 2, digest: "new" };
    first.resolve({ workspaces: [workspace("one")], sessions: [session("moving", "one")] });

    await expect(pending).resolves.toEqual({
      scope: { boot: "boot", attribution: 2, registry: 2, workspaces: ["one"] },
      result: { workspaces: [workspace("one")], sessions: [] },
    });
    expect(read.mock.calls).toEqual([
      [new Set(["one"]), undefined],
      [new Set(["one"]), undefined],
    ]);
  });

  it("rejects a slow scoped reply after a newer activity version is published", async () => {
    const snapshot = registry();
    let activityRevision = 0;
    const started = Promise.withResolvers<void>();
    const old = Promise.withResolvers<unknown>();
    const catalog = (updated_at: string) => ({
      workspaces: snapshot.workspaces,
      sessions: [{ ...session("visible", "one"), updated_at }, session("hidden", "two")],
    });
    const read = vi
      .fn()
      .mockImplementationOnce(() => {
        started.resolve();
        return old.promise;
      })
      .mockResolvedValueOnce(catalog("2026-12-15T00:00:02Z"));
    const request = () =>
      requestScopedCatalog(
        { operation: "catalog" },
        { workspaces: ["one"] },
        () => snapshot,
        read,
        (rows) => rows,
        () => activityRevision,
      );

    const stale = expect(request()).rejects.toThrow("catalog-stale");
    await started.promise;
    activityRevision++;
    await expect(request()).resolves.toMatchObject({
      result: { sessions: [{ id: "visible", updated_at: "2026-12-15T00:00:02Z" }] },
    });
    old.resolve(catalog("2026-12-15T00:00:01Z"));
    await stale;
  });

  it("discards a failed stale read and reports a retryable stale catalog after a second move", async () => {
    let snapshot = registry();
    const firstStart = Promise.withResolvers<void>();
    const first = Promise.withResolvers<unknown>();
    const secondStart = Promise.withResolvers<void>();
    const second = Promise.withResolvers<unknown>();
    const read = vi
      .fn()
      .mockImplementationOnce(() => {
        firstStart.resolve();
        return first.promise;
      })
      .mockImplementationOnce(() => {
        secondStart.resolve();
        return second.promise;
      });
    const pending = readScopedCatalog({ workspaces: "registered" }, () => snapshot, read);
    const failure = expect(pending).rejects.toThrow("catalog-stale");
    await firstStart.promise;
    snapshot = { ...snapshot, attribution: 2, workspaces: [workspace("two")], digest: "new" };
    first.reject(new Error("private-read-failure"));
    await secondStart.promise;
    snapshot = { ...snapshot, attribution: 3 };
    second.resolve({ workspaces: [workspace("two")], sessions: [session("moving", "two")] });
    await failure;
    expect(read.mock.calls).toEqual([
      [new Set(["one", "two"]), undefined],
      [new Set(["two"]), undefined],
    ]);
  });

  it("uses the registration digest as a backstop when the paths change without a version event", async () => {
    let snapshot = registry();
    const relocated = { ...workspace("one"), path: "/relocated" };
    const read = vi
      .fn()
      .mockImplementationOnce(async () => {
        snapshot = { ...snapshot, digest: "new-path", workspaces: [relocated, workspace("two")] };
        return { workspaces: [workspace("one")], sessions: [] };
      })
      .mockResolvedValueOnce({ workspaces: [relocated, workspace("two")], sessions: [] });

    await expect(readScopedCatalog({ workspaces: ["one"] }, () => snapshot, read)).resolves.toEqual(
      {
        scope: { boot: "boot", attribution: 1, registry: 1, workspaces: ["one"] },
        result: { workspaces: [relocated], sessions: [] },
      },
    );
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("filters related sessions, alias identifiers and source issues within the same workspaces and agents", async () => {
    const nested = { ...workspace("two"), path: "/one/hidden" };
    const snapshot = registry([workspace("one"), nested]);
    const sources = [
      { workspaceId: "one", agent: "codex", reasons: ["source-partial"] },
      { workspaceId: "one", agent: "claude-code", reasons: ["source-partial"] },
      { workspaceId: "two", agent: "codex", reasons: ["source-partial"] },
    ];
    const read = vi.fn(async () => ({
      workspaces: [{ ...workspace("one"), checkout: { primary_path: nested.path } }, nested],
      sessions: [
        {
          ...session("visible", "one"),
          forked_from_session_id: "hidden",
          spawned_by_session_id: "parent",
          sourceSessionId: "hidden",
          indexedSessionId: "ambiguous",
          indexedSessionIds: ["unverified", "ambiguous"],
          orchestration: { role: "worker", leadId: "hidden", name: "private-name" },
          worktree: { path: nested.path + "/worktree" },
        },
        {
          ...session("unverified-worker", "one"),
          orchestration: { role: "worker", leadId: "legacy-parent", name: "worker-1" },
        },
        session("hidden", "two"),
        session("other-agent", "one", "claude-code"),
        {
          ...session("parent", "one"),
          indexedSessionId: "legacy-parent",
          sourceSessionId: "own-native-id",
          worktree: { path: "/one/linked" },
        },
      ],
      incompleteSources: sources,
      sourceIssues: sources,
      taskSummarySourceCoverage: { indexEnabled: true, managedComplete: false, sources },
    }));

    await expect(
      readScopedCatalog(
        { workspaces: ["one", "not-registered"], agents: ["codex"] },
        () => snapshot,
        read,
      ),
    ).resolves.toEqual({
      scope: { boot: "boot", registry: 1, attribution: 1, workspaces: ["one"] },
      result: {
        workspaces: [{ ...workspace("one"), checkout: { primary_path: null } }],
        sessions: [
          {
            ...session("visible", "one"),
            forked_from_session_id: null,
            spawned_by_session_id: "parent",
            sourceSessionId: null,
          },
          session("unverified-worker", "one"),
          {
            ...session("parent", "one"),
            sourceSessionId: "own-native-id",
            worktree: { path: "/one/linked" },
          },
        ],
        incompleteSources: sources.slice(0, 1),
        sourceIssues: sources.slice(0, 1),
        taskSummarySourceCoverage: { indexEnabled: true, sources: sources.slice(0, 1) },
      },
    });
    expect(read).toHaveBeenCalledExactlyOnceWith(new Set(["one"]), new Set(["codex"]));
  });
});

it("keeps a multiply claimed alias invalid in either catalog order", () => {
  const first = { id: "first", indexedSessionId: "shared" };
  const second = { id: "second", indexedSessionIds: ["shared"] };

  expect(catalogAliasOwners([first, second]).get("shared")).toBeNull();
  expect(catalogAliasOwners([second, first]).get("shared")).toBeNull();
  expect(catalogAliasOwners([first, second, first]).get("shared")).toBeNull();
});

it("keeps only unambiguous aliases from the full peer catalog", () => {
  const registrations = [workspace("one"), workspace("two")];
  const lead = {
    ...session("lead", "one"),
    indexedSessionId: "old-lead",
    indexedSessionIds: ["old-lead", "shadowed", "claimed-twice"],
    orchestration: { role: "lead", workers: 3, reports: 5, paused: false },
  };
  const worker = {
    ...session("worker", "one"),
    indexedSessionIds: ["old-worker", "only-worker"],
    orchestration: { role: "worker", leadId: "old-lead", name: "worker-1" },
  };
  const hiddenWorker = {
    ...session("hidden-lead-worker", "one"),
    orchestration: { role: "worker", leadId: "old-hidden-lead", name: "worker-2" },
  };
  const conflictedWorker = {
    ...session("conflicted-worker", "one"),
    orchestration: { role: "worker", leadId: "claimed-twice", name: "worker-3" },
  };
  const projected = projectCatalog(
    {
      workspaces: registrations,
      sessions: [
        { ...session("different-agent", "one", "claude-code"), indexedSessionId: "claimed-twice" },
        lead,
        worker,
        hiddenWorker,
        conflictedWorker,
        { ...session("shadowed", "two"), indexedSessionId: "old-hidden-lead" },
      ],
    },
    { workspaces: new Set(["one"]), agents: new Set(["codex"]) },
    registrations,
  );
  expect(projected.sessions).toEqual([
    {
      ...lead,
      indexedSessionIds: ["old-lead"],
      orchestration: {
        role: "lead",
        workers: 1,
        reports: 0,
        paused: false,
        reportsUnavailable: true,
      },
    },
    worker,
    session("hidden-lead-worker", "one"),
    session("conflicted-worker", "one"),
  ]);
});
it("withdraws a paired catalog alias when a hidden canonical row appears", () => {
  const visible = {
    id: "worker",
    workspace_id: "visible",
    agent: "claude-code",
    indexedSessionId: "shadowed",
    indexedSessionIds: ["still-valid"],
  };
  const before = { sessions: [visible] };
  const after = {
    sessions: [visible, { id: "shadowed", workspace_id: "hidden", agent: "codex" }],
  };
  expect(new SessionCatalogStream(before).reconcile(before, after, false)).toEqual({
    domains: ["catalog"],
  });
  expect(new SessionCatalogStream(after).reconcile(after, before, false)).toEqual({
    domains: ["catalog"],
  });

  const updated = { sessions: [{ ...visible, origin: "interactive" }, after.sessions[1]] };
  expect(new SessionCatalogStream(after).reconcile(after, updated, false)).toEqual({
    domains: ["catalog"],
  });

  const renamed = { sessions: [{ ...visible, title: "Updated title" }, after.sessions[1]] };
  expect(new SessionCatalogStream(after).reconcile(after, renamed, false)).toEqual({
    domains: ["catalog"],
    catalogPatch: {
      updates: [
        {
          sessionId: "worker",
          workspaceId: "visible",
          auxiliary: false,
          title: "Updated title",
        },
      ],
    },
  });
});
