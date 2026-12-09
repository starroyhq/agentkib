// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { canonicalize } from "../../../packages/backend/src/paths";
import { BackendStore } from "../../../packages/backend/src/store";
import { explicitWorkspacePrefillKey } from "../../../packages/backend/src/workspace-store";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = canonicalize(mkdtempSync(path.join(os.tmpdir(), "git-checkouts-")));
  roots.push(root);
  const home = path.join(root, "home"),
    codexHome = path.join(home, ".codex"),
    repo = path.join(root, "repo");
  mkdirSync(repo, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_CONFIG_SYSTEM: os.devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env, stdio: "pipe" }).toString().trim();
  git(repo, "init", "--quiet", "--template=", "-b", "main");
  writeFileSync(path.join(repo, "README.md"), "fixture\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "--quiet", "-m", "init");
  const worktree = (target: string, branch: string) => {
    mkdirSync(path.dirname(target), { recursive: true });
    git(repo, "worktree", "add", "--quiet", "-b", branch, target);
    return target;
  };
  return { root, codexHome, repo, worktree };
}

it("registers verified outside worktrees without granting them to primary-only readers", () => {
  const f = fixture();
  const linked = f.worktree(path.join(f.codexHome, "worktrees", "outside"), "outside");
  const unrelated = path.join(f.root, "unrelated");
  mkdirSync(unrelated);
  const store = new BackendStore(":memory:");
  try {
    const context = { agent_homes: [], agentkib_home: null };
    const inspection = { summary: null, assets: [], error: null };
    const manual = store.workspaces.prepareWorkspace("add", f.repo, context);
    store.workspaces.addWorkspace(manual, inspection);
    store.sql.run(
      "INSERT INTO schema_meta(key,value) VALUES (?,'complete')",
      explicitWorkspacePrefillKey,
    );
    const snapshot = {
      candidates: [
        {
          path: unrelated,
          source_agent: null,
          evidence: "scan-marker",
          last_active_at: null,
          session_count: 0,
          repository_group_id: null,
        },
      ],
      errors: [],
      installations: [],
      home_assets: [],
      source_diagnostics: [],
    };
    const plan = store.workspaces.prepareDiscovery(snapshot, context);
    const derived = plan.workspaces.find(({ path }) => path === linked);
    expect(derived).toBeDefined();
    expect(plan.workspaces.map(({ path }) => path).sort()).toEqual([f.repo, linked].sort());
    store.workspaces.syncDiscovery(
      plan,
      snapshot,
      plan.workspaces.map(({ id }) => ({ id, inspection })),
      "2026-12-09T00:00:00Z",
    );
    expect(store.workspacePath(derived!.id)).toBe(linked);
    expect(store.workspaces.catalogWorkspaceIds()).toEqual(new Set([manual.id, derived!.id]));
    expect(store.workspaces.catalogWorkspaceIds(new Set([manual.id]))).toEqual(
      new Set([manual.id]),
    );

    store.workspaces.excludeWorkspace(derived!.id);
    expect(store.workspaces.catalogWorkspaceIds()).toEqual(new Set([manual.id]));
    expect(store.workspacePath(derived!.id)).toBe(linked);
    store.workspaces.restoreExcludedWorkspace(linked);
    expect(store.workspaces.catalogWorkspaceIds()).toEqual(new Set([manual.id, derived!.id]));

    rmSync(linked, { recursive: true });
    const afterRemoval = store.workspaces.prepareDiscovery(snapshot, context);
    store.workspaces.syncDiscovery(
      afterRemoval,
      snapshot,
      afterRemoval.workspaces.map(({ id }) => ({ id, inspection })),
      "2026-12-09T00:01:00Z",
    );
    expect(store.workspaces.catalogWorkspaceIds()).toEqual(new Set([manual.id, derived!.id]));

    store.workspaces.removeFromSidebar(manual.id, () => true);
    expect(store.workspaces.catalogWorkspaceIds()).toEqual(new Set());
    expect(store.workspacePath(derived!.id)).toBe(linked);
  } finally {
    store.close();
  }
});
