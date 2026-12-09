// @vitest-environment node
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { linkedWorkspaceCheckouts } from "../../../packages/backend/src/git-checkouts";
import {
  canonicalize,
  isDirectory,
  isProbeWorkspace,
  pathIdentity,
} from "../../../packages/backend/src/paths";
import { BackendStore } from "../../../packages/backend/src/store";
import { explicitWorkspacePrefillKey } from "../../../packages/backend/src/workspace-store";

vi.mock("../../../packages/backend/src/git-checkouts", async (original) => {
  const actual = await original<typeof import("../../../packages/backend/src/git-checkouts")>();
  return { ...actual, linkedWorkspaceCheckouts: vi.fn(actual.linkedWorkspaceCheckouts) };
});
vi.mock("../../../packages/backend/src/paths", async (original) => {
  const actual = await original<typeof import("../../../packages/backend/src/paths")>();
  return {
    ...actual,
    isDirectory: vi.fn(actual.isDirectory),
    isProbeWorkspace: vi.fn(actual.isProbeWorkspace),
    pathIdentity: vi.fn(actual.pathIdentity),
  };
});

const context = { agent_homes: [], agentkib_home: null };
const inspection = { summary: null, assets: [], error: null };
const snapshot = {
  candidates: [],
  errors: [],
  installations: [],
  home_assets: [],
  source_diagnostics: [],
};

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.clearAllMocks();
});

function fixture() {
  const directory = canonicalize(mkdtempSync(path.join(os.tmpdir(), "workspace-filesystem-")));
  const workspace = path.join(directory, "project");
  mkdirSync(workspace);
  const store = new BackendStore(":memory:");
  cleanups.push(
    () => store.close(),
    () => rmSync(directory, { recursive: true, force: true }),
  );
  const plan = store.workspaces.prepareWorkspace("add", workspace, context);
  store.workspaces.addWorkspace(plan, inspection);
  return { directory, workspace, store, id: plan.id };
}

function discover(store: BackendStore) {
  const plan = store.workspaces.prepareDiscovery(snapshot, context);
  store.workspaces.syncDiscovery(
    plan,
    snapshot,
    plan.workspaces.map(({ id }) => ({ id, inspection })),
    "2026-12-09T00:00:00Z",
  );
}

it("projects unplug and remount at discovery boundaries without checking the disk on read", () => {
  const { directory, workspace, store, id } = fixture();
  const unplugged = path.join(directory, "unplugged");
  discover(store);

  renameSync(workspace, unplugged);
  vi.clearAllMocks();
  expect(store.getWorkspace(id)).toMatchObject({ status: "healthy" });
  expect(store.listWorkspaces()).toMatchObject([{ id, status: "healthy" }]);
  expect(isDirectory).not.toHaveBeenCalled();

  discover(store);
  expect(store.getWorkspace(id)).toMatchObject({ status: "attention" });
  renameSync(unplugged, workspace);
  expect(store.getWorkspace(id)).toMatchObject({ status: "attention" });
  discover(store);
  expect(store.getWorkspace(id)).toMatchObject({ status: "healthy" });
});

it("keeps filesystem probes out of visibility reads and the discovery write lock", () => {
  const { store, id } = fixture();
  store.sql.run(
    "INSERT INTO schema_meta(key,value) VALUES (?,'complete')",
    explicitWorkspacePrefillKey,
  );

  const phases: string[] = [];
  let reading = false;
  function watch<Args extends unknown[], Result>(name: string, probe: (...args: Args) => Result) {
    const mocked = vi.mocked(probe);
    const original = mocked.getMockImplementation()!;
    mocked.mockImplementation((...args: Args) => {
      if (reading || store.sql.database.isTransaction) phases.push(name);
      return original(...args);
    });
    cleanups.unshift(() => mocked.mockReset());
  }
  watch("directory availability", isDirectory);
  watch("probe marker", isProbeWorkspace);
  watch("path identity", pathIdentity);
  watch("linked checkouts", linkedWorkspaceCheckouts);

  discover(store);
  store.sessions.sync(id, "claude-code", []);
  reading = true;
  expect(store.workspaces.catalogWorkspaceIds()).toEqual(new Set([id]));
  expect(phases).toEqual([]);
});

it("does not check availability of unrelated dormant rows on catalog reads", () => {
  const { directory, store, id } = fixture();
  const unrelated = path.join(directory, "unrelated");
  mkdirSync(unrelated);
  const discovery = {
    ...snapshot,
    candidates: [
      {
        path: unrelated,
        source_agent: "codex",
        evidence: "session-cwd",
        repository_group_id: "unrelated",
        last_active_at: null,
        session_count: 1,
      },
    ],
  };
  const plan = store.workspaces.prepareDiscovery(discovery, context);
  store.workspaces.syncDiscovery(
    plan,
    discovery,
    plan.workspaces.map(({ id }) => ({ id, inspection })),
    "2026-12-09T00:00:00Z",
  );
  store.sql.run(
    "INSERT INTO schema_meta(key,value) VALUES (?,'complete')",
    explicitWorkspacePrefillKey,
  );

  vi.clearAllMocks();
  expect(store.workspaces.catalogWorkspaceIds()).toEqual(new Set([id]));
  expect(isDirectory).not.toHaveBeenCalledWith(unrelated);
});
