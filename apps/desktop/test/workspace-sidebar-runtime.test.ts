// @vitest-environment node
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import { afterEach, expect, it } from "vitest";
import { openManagedLedger } from "../../../packages/backend/src/managed-ledger";
import {
  BACKEND_PREFILL_EXPLICIT_WORKSPACES,
  BACKEND_REMOVE_SIDEBAR_WORKSPACE,
  BACKEND_SIDEBAR_WORKSPACES,
  BACKEND_SUGGESTED_WORKSPACES,
} from "../../../packages/backend/src/migration";
import { canonicalize } from "../../../packages/backend/src/paths";
import { BackendStore } from "../../../packages/backend/src/store";
import { explicitWorkspaceRuntimeRequest } from "../../../packages/backend/src/workspaces/explicit-workspace-runtime";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

function fixture() {
  const root = canonicalize(mkdtempSync(path.join(tmpdir(), "workspace-sidebar-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new BackendStore(path.join(root, "agentkib.db"));
  cleanup.push(() => store.close());
  const context = { agent_homes: [], agentkib_home: null, user_home: root };
  const workspace = path.join(root, "project");
  mkdirSync(workspace);
  const plan = store.workspaces.prepareWorkspace("add", workspace, context);
  store.workspaces.addWorkspace(plan, { summary: null, error: null, assets: [] });
  const environment = { HOME: root, USERPROFILE: root };
  const request = (method: string, input: Record<string, unknown> = {}) =>
    explicitWorkspaceRuntimeRequest(method, input, store, root, environment, () => {});
  request(BACKEND_PREFILL_EXPLICIT_WORKSPACES, { authorizedWorkspaceIds: [] });
  return { root, store, context, workspace, id: plan.id, request };
}

it("rechecks a Worker assignment before removing the sidebar source", () => {
  const f = fixture();
  const ledger = openManagedLedger(f.root, true)!;
  cleanup.push(() => ledger.close());
  ledger.exec(`
    CREATE TABLE IF NOT EXISTS orchestration_leads(session_id TEXT PRIMARY KEY, record TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS managed_sessions(id TEXT PRIMARY KEY, record TEXT NOT NULL);
  `);
  ledger
    .prepare("INSERT INTO managed_sessions VALUES (?,?)")
    .run("lead", JSON.stringify({ workspace_id: f.id }));
  ledger
    .prepare("INSERT INTO orchestration_leads VALUES (?,?)")
    .run("lead", JSON.stringify({ lanes: [{ sessionId: "worker", workspaceId: f.id }] }));
  expect(f.request(BACKEND_SIDEBAR_WORKSPACES)).toMatchObject({
    workspaces: [{ id: f.id, removeAvailable: false }],
  });
  expect(() => f.request(BACKEND_REMOVE_SIDEBAR_WORKSPACE, { id: f.id })).toThrow(
    REMOTE_ERROR_CODES.sessionBusy,
  );
  ledger.exec("DELETE FROM orchestration_leads");
  f.request(BACKEND_REMOVE_SIDEBAR_WORKSPACE, { id: f.id });
  expect(f.request(BACKEND_SIDEBAR_WORKSPACES)).toEqual({ workspaces: [] });
  expect(f.store.workspacePath(f.id)).toBe(f.workspace);
});

it("suggests unadded project directories with sessions without registering them", () => {
  const f = fixture();
  const candidate = path.join(f.root, "candidate");
  mkdirSync(candidate);
  const source = {
    path: candidate,
    source_agent: "codex",
    evidence: "session-cwd",
    last_active_at: "2026-12-09T00:00:00Z",
    session_count: 2,
    repository_group_id: null,
  };
  const snapshot = {
    candidates: [source, { ...source, path: f.root }, { ...source, path: f.workspace }],
    errors: [],
    installations: [],
    home_assets: [],
    source_diagnostics: [],
  };
  expect(f.request(BACKEND_SUGGESTED_WORKSPACES, { snapshot, context: f.context })).toEqual([
    source,
  ]);
  expect(f.store.workspaceIds()).toEqual([f.id]);
});
