import { describe, expect, it } from "vitest";
import { planSessionScopeMigration } from "../../../packages/backend/src/sessions/session-scope-migration";
import type { SessionScopeRegistryLookup } from "../../../packages/backend/src/sessions/session-scope-registry";

const registration = (
  sessionId: string,
  scope: "owned" | "imported",
  revokedAt: string | null = null,
): SessionScopeRegistryLookup => ({
  sessionId,
  workspaceId: "workspace",
  agent: "codex",
  scope,
  evidence: scope === "owned" ? "created" : "explicit-import",
  nativeIdentityHash: scope === "owned" ? "sha256:fixture" : null,
  sourceHostId: null,
  recordedAt: "2026-12-28T00:00:00Z",
  revokedAt,
  registryGeneration: 2n,
});

describe("session scope migration plan", () => {
  it("counts only positive registrations and leaves missing rows unregistered", () => {
    const plan = planSessionScopeMigration(
      [
        {
          id: "owned",
          workspace_id: "workspace",
          agent: "codex",
          nativeIdentityHash: "sha256:fixture",
          updated_at: "2026-12-28",
        },
        {
          id: "imported",
          workspace_id: "workspace",
          agent: "codex",
          nativeIdentityHash: null,
          updated_at: "2026-12-27",
        },
        {
          id: "missing",
          workspace_id: "workspace",
          agent: "claude-code",
          created_at: "2026-12-26",
        },
        { id: "revoked", workspace_id: "workspace", agent: "codex", created_at: "2026-12-25" },
      ],
      [
        registration("owned", "owned"),
        registration("imported", "imported"),
        registration("revoked", "owned", "2026-12-28T01:00:00Z"),
      ],
    );

    expect(plan).toMatchObject({ total: 4, owned: 1, imported: 1, unregistered: 2 });
    expect(plan.candidates.map(({ sessionId, disposition }) => [sessionId, disposition])).toEqual([
      ["owned", "owned"],
      ["imported", "imported"],
      ["missing", "unregistered"],
      ["revoked", "unregistered"],
    ]);
  });
});
