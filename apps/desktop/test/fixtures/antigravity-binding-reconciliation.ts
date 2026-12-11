import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { onTestFinished } from "vitest";
import {
  managedBindingHostId,
  type ManagedBindingIdentity,
} from "../../../../packages/backend/src/sessions/managed-bindings";
import { BackendStore } from "../../../../packages/backend/src/store";

const nativeId = "11111111-2222-4333-8444-555555555555";

export function antigravityBindingReconciliationFixture() {
  const dataDir = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-binding-reconciliation-")));
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  const workspace = path.join(dataDir, "workspace");
  const home = path.join(dataDir, "home");
  const nativeRoot = path.join(home, ".gemini", "antigravity-cli", "conversations");
  const nativeFile = path.join(nativeRoot, `${nativeId}.db`);
  mkdirSync(workspace);
  mkdirSync(nativeRoot, { recursive: true });
  const nativeDatabase = new DatabaseSync(nativeFile);
  nativeDatabase.close();

  function withStore<T>(read: (store: BackendStore) => T): T {
    const store = new BackendStore(path.join(dataDir, "agentkib.db"));
    try {
      return read(store);
    } finally {
      store.close();
    }
  }

  function addWorkspace(store: BackendStore) {
    return store.workspaces.addWorkspace(
      store.workspaces.prepareWorkspace("add", workspace, { agent_homes: [], agentkib_home: null }),
      { summary: null, assets: [], error: null },
    );
  }

  const binding = withStore((store): ManagedBindingIdentity => ({
    sessionId: store.sessions.id("antigravity", nativeId),
    provider: "antigravity",
    nativeId,
    slotId: null,
    verifiedCwd: workspace,
    workspaceId: addWorkspace(store),
    workspaceRoot: workspace,
    hostId: managedBindingHostId(store.sessions.identitySalt()),
    storageScope: "provider-default",
    ownershipMode: "compat-default",
  }));

  function project() {
    withStore((store) =>
      store.sessions.sync(
        binding.workspaceId,
        "antigravity",
        [
          {
            native_ref: nativeId,
            agent: "antigravity",
            title: "Synthetic AGY conversation",
            created_at: null,
            updated_at: null,
            message_count: 1,
            git_branch: null,
            archived: false,
            sidechain: false,
            availability: "readable",
            origin: "interactive",
            cwd: workspace,
          },
        ],
        false,
      ),
    );
  }

  return { dataDir, home, nativeFile, workspace, binding, withStore, addWorkspace, project };
}
