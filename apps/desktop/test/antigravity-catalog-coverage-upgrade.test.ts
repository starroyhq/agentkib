// @vitest-environment node
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { AntigravityBindingCatalog } from "../../../packages/backend/src/agents/antigravity/binding-catalog";
import { SessionIndex } from "../../../packages/backend/src/session-index";
import type { SessionReaders } from "../../../packages/backend/src/session-readers";
import { registerManagedBinding } from "../../../packages/backend/src/sessions/managed-bindings";
import { BackendStore } from "../../../packages/backend/src/store";
import { antigravityBindingReconciliationFixture } from "./fixtures/antigravity-binding-reconciliation";

const watermark = "2026-12-15T02:30:00Z";
const recordedFailure = '["antigravity-acp-list"]';
afterEach(() => vi.useRealTimers());

it.each(["binding-only", "masked failure", "full scan", "recorded failure"] as const)(
  "refreshes %s coverage from revision 1 without losing cached rows or other sources",
  async (prior) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse(watermark) - 600_000);
    const fixture = antigravityBindingReconciliationFixture();
    const { binding, dataDir, home, native } = fixture;
    const { workspaceId, provider } = binding;
    const other = { ...native, agent: "codex", title: "Codex row" } as const;
    if (prior === "binding-only" || prior === "masked failure")
      expect(registerManagedBinding(dataDir, binding).status).toBe("created");
    fixture.withStore((store) => {
      if (prior === "masked failure" || prior === "recorded failure") {
        store.sessions.sync(workspaceId, provider, [
          { ...native, native_ref: "22222222-3333-4444-8555-666666666666", title: "Previous row" },
        ]);
        store.sessions.failure(workspaceId, provider, recordedFailure);
      }
      vi.setSystemTime(Date.parse(watermark));
      store.sessions.sync(workspaceId, other.agent, [other]);
      if (prior === "full scan") store.sessions.sync(workspaceId, provider, [native]);
      if (prior === "binding-only" || prior === "masked failure") {
        const catalog = new AntigravityBindingCatalog(dataDir, { HOME: home, PATH: home });
        expect(catalog.reconcile(store.sessions, workspaceId)).toEqual([binding.sessionId]);
        // Replay the watermark written by revision 1 after the same row-only projection.
        store.sql.run(
          "UPDATE conversation_index_status SET last_attempt_at=?,last_success_at=?,error_key=NULL,error_detail=NULL WHERE workspace_id=? AND agent='antigravity'",
          watermark,
          watermark,
          workspaceId,
        );
      }
      store.sql.run("UPDATE schema_meta SET value='1' WHERE key='session_directory_revision'");
    });

    vi.setSystemTime(Date.parse(watermark) + 30_000);
    const newRow = {
      ...native,
      native_ref: "33333333-4444-4555-8666-777777777777",
      title: "New CLI conversation",
    };
    const list = vi.fn<SessionReaders["list"]>(async (agent) => ({
      sessions: agent === provider ? [newRow, native] : [],
      incomplete: false,
    }));
    const newId = fixture.withStore((store) => store.sessions.id(provider, newRow.native_ref));
    const refresh = async (first: boolean) => {
      const store = new BackendStore(path.join(dataDir, "agentkib.db"));
      const index = new SessionIndex(store.sessions, { list }, () => true);
      try {
        const status = store.sessions.status(workspaceId);
        expect(status.find(({ agent }) => agent === other.agent)).toMatchObject({
          freshness: "fresh",
          last_success_at: watermark,
        });
        if (first) {
          const rows = store.sessions.list(workspaceId);
          expect(rows.filter(({ agent }) => agent === provider)).toHaveLength(
            prior === "masked failure" ? 2 : 1,
          );
          expect(index.catalogSources([workspaceId])).toContainEqual(
            expect.objectContaining({ agent: provider, complete: false }),
          );
          expect(status.find(({ agent }) => agent === provider)).toMatchObject(
            prior === "recorded failure"
              ? {
                  freshness: "stale",
                  last_success_at: "2026-12-15T02:20:00Z",
                  error_detail: recordedFailure,
                }
              : {
                  freshness: "unavailable",
                  last_attempt_at: watermark,
                  last_success_at: null,
                  error_detail: null,
                },
          );
        } else {
          expect(index.catalogSources([workspaceId])).toContainEqual(
            expect.objectContaining({ agent: provider, complete: true }),
          );
        }
        expect(await index.refresh({ workspaceId, force: false })).toContainEqual(
          expect.objectContaining({ id: newId, title: newRow.title }),
        );
      } finally {
        index.close();
        store.close();
      }
    };
    await refresh(true);
    await refresh(false);
    expect(list.mock.calls.filter(([agent]) => agent === provider)).toHaveLength(1);
    expect(list.mock.calls.filter(([agent]) => agent === other.agent)).toHaveLength(0);
  },
);
