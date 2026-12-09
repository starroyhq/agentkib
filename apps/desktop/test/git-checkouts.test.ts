import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { BroadcastChannel } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  catalogCheckouts,
  CheckoutSnapshot,
  GitCheckouts,
  normalizeOrigin,
  readCatalogCheckoutFacts,
  repositoryGroupId,
} from "../../../packages/backend/src/git-checkouts";
import { CatalogCheckoutWork } from "../../../packages/backend/src/catalog-checkout-work";
import { canonicalize } from "../../../packages/backend/src/paths";
import { BackendStore } from "../../../packages/backend/src/store";
import { explicitWorkspacePrefillKey } from "../../../packages/backend/src/workspace-store";

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readdirSync: vi.fn(fs.readdirSync), readFileSync: vi.fn(fs.readFileSync) };
});

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    try {
      chmodSync(path.join(root, "locked"), 0o755);
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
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
  git(repo, "remote", "add", "origin", "https://example.invalid/team/repo.git");
  writeFileSync(path.join(repo, "README.md"), "fixture\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "--quiet", "-m", "init");
  const worktree = (target: string, branch: string) => {
    mkdirSync(path.dirname(target), { recursive: true });
    git(repo, "worktree", "add", "--quiet", "-b", branch, target);
    return target;
  };
  const group = repositoryGroupId(canonicalize(path.join(repo, ".git")));
  return { root, home, codexHome, repo, git, worktree, group };
}

function checkoutWorkerFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "git-checkout-worker-"));
  roots.push(root);
  const workerFile = path.join(root, "checkout.cjs");
  writeFileSync(
    workerFile,
    `
const { BroadcastChannel, parentPort } = require("node:worker_threads");
parentPort.on("message", ({ id, input }) => {
  const reply = (result) => parentPort.postMessage({ kind: "result", id, ...result });
  const action = input.workspaces[0]?.id;
  const value = { workspaces: new Map(), sessions: [] };
  if (action === "report-error") return reply({ error: "fixture worker read failed" });
  if (action === "throw") throw new Error("fixture worker threw");
  if (action === "exit") process.exit(17);
  if (action === "block") {
    const channel = new BroadcastChannel(input.codexHome);
    channel.postMessage("started");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
    channel.close();
    return reply({ value });
  }
  if (action === "hold") {
    const channel = new BroadcastChannel(input.codexHome);
    channel.onmessage = ({ data }) => {
      if (data !== "release") return;
      channel.close();
      reply({ value });
    };
    return channel.postMessage("started");
  }
  reply({ value });
});
`,
  );
  const channel = new BroadcastChannel(root);
  const started = Promise.withResolvers<void>();
  channel.onmessage = ({ data }) => {
    if (data === "started") started.resolve();
  };
  const worker = new CatalogCheckoutWork(workerFile);
  return {
    worker,
    input: (id = "ok") => ({ codexHome: root, workspaces: [{ id, path: root }], directories: [] }),
    started: started.promise,
    release: () => channel.postMessage("release"),
    async close() {
      channel.close();
      await worker.close();
    },
  };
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

    rmSync(linked, { recursive: true });
    expect(store.workspaces.catalogWorkspaceIds()).toEqual(new Set([manual.id, derived!.id]));
    expect(store.workspacePath(derived!.id)).toBe(linked);
  } finally {
    store.close();
  }
});

it("reuses worktree facts and rescans only the repository whose Git metadata changed", () => {
  const left = fixture();
  const right = fixture();
  left.worktree(path.join(left.root, "linked-left"), "linked-left");
  const rightWorktree = right.worktree(path.join(right.root, "linked-right"), "linked-right");
  const leftGit = path.join(left.repo, ".git");
  const rightGit = path.join(right.repo, ".git");
  const input = {
    workspaces: [
      { id: "left", path: left.repo },
      { id: "right", path: right.repo },
    ],
    codexHome: left.codexHome,
    directories: [],
  };
  const scans = () =>
    vi
      .mocked(readdirSync)
      .mock.calls.map(([directory]) => directory)
      .filter(
        (directory) =>
          directory === path.join(leftGit, "worktrees") ||
          directory === path.join(rightGit, "worktrees"),
      );
  const reads = () =>
    vi
      .mocked(readFileSync)
      .mock.calls.map(([file]) => String(file))
      .filter(
        (file) => file.startsWith(leftGit + path.sep) || file.startsWith(rightGit + path.sep),
      );
  vi.mocked(readdirSync).mockClear();
  const first = readCatalogCheckoutFacts(input);
  expect(scans()).toEqual([path.join(leftGit, "worktrees"), path.join(rightGit, "worktrees")]);
  vi.mocked(readdirSync).mockClear();
  vi.mocked(readFileSync).mockClear();
  expect(readCatalogCheckoutFacts(input)).toEqual(first);
  expect(scans()).toHaveLength(0);
  expect(reads()).toHaveLength(0);

  writeFileSync(path.join(leftGit, "HEAD"), "ref: refs/heads/changed\n");
  expect(readCatalogCheckoutFacts(input).workspaces.get("left")?.branch).toBe("changed");
  expect(scans()).toEqual([path.join(leftGit, "worktrees")]);
  expect(reads()).not.toContain(path.join(rightGit, "HEAD"));
  expect(reads().every((file) => file.startsWith(leftGit + path.sep))).toBe(true);
  vi.mocked(readdirSync).mockClear();

  // Moving a worktree updates its gitdir pointer, not necessarily the parent directory.
  const moved = path.join(right.root, "moved-right");
  right.git(right.repo, "worktree", "move", rightWorktree, moved);
  expect(readCatalogCheckoutFacts(input).workspaces.get("right")).toEqual(
    first.workspaces.get("right"),
  );
  expect(scans()).toEqual([path.join(rightGit, "worktrees")]);
});

describe("catalog checkout worker failures", () => {
  const emptyFacts = { workspaces: new Map(), sessions: [] };

  it.each(["report-error", "throw", "exit"])("recovers after %s", async (action) => {
    const f = checkoutWorkerFixture();
    try {
      await expect(f.worker.read(f.input(action))).rejects.toMatchObject({
        reason: "worker-failed",
      });
      await expect(f.worker.read(f.input())).resolves.toEqual(emptyFacts);
    } finally {
      await f.close();
    }
  });

  it("terminates a timed-out read and serves the next read", async () => {
    const f = checkoutWorkerFixture();
    vi.useFakeTimers();
    try {
      const read = f.worker.read(f.input("block"), Date.now() + 1_000);
      const expired = expect(read).rejects.toMatchObject({ reason: "deadline-exceeded" });
      await f.started;
      await vi.advanceTimersByTimeAsync(1_000);
      await expired;
      await expect(f.worker.read(f.input())).resolves.toEqual(emptyFacts);
    } finally {
      try {
        await f.close();
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("rejects a full queue and accepts reads after it drains", async () => {
    const f = checkoutWorkerFixture();
    try {
      const active = f.worker.read(f.input("hold"));
      await f.started;
      const admitted = Promise.allSettled([
        active,
        ...Array.from({ length: 8 }, () => f.worker.read(f.input())),
      ]);
      await expect(f.worker.read(f.input())).rejects.toMatchObject({ reason: "queue-full" });
      f.release();
      expect(await admitted).toEqual(
        Array.from({ length: 9 }, () => ({ status: "fulfilled", value: emptyFacts })),
      );
      await expect(f.worker.read(f.input())).resolves.toEqual(emptyFacts);
    } finally {
      await f.close();
    }
  });
});

describe("git checkout facts", () => {
  it("projects the same checkout facts in the bundled read worker", async () => {
    const f = fixture();
    const checkout = f.worktree(path.join(f.root, "linked"), "feature/linked");
    const worker = new CatalogCheckoutWork(path.resolve("dist-electron/backend-handoff-read.cjs"));
    const input = {
      codexHome: f.codexHome,
      workspaces: [
        { id: "main", path: f.repo },
        { id: "linked", path: checkout },
      ],
      directories: [null, { cwd: path.join(checkout, "src"), git_origin_url: null }],
    };
    try {
      const facts = await worker.read(input);
      expect(facts).toEqual(readCatalogCheckoutFacts(input));
      expect(facts.workspaces.get("linked")).toMatchObject({ kind: "worktree" });
      expect(facts.sessions[1]).toMatchObject({ branch: "feature/linked", path: checkout });
    } finally {
      await worker.close();
    }
    await expect(worker.read(input)).rejects.toMatchObject({ reason: "backend-closing" });
  });

  it("shares checkout facts across session directories while preserving nested repositories", () => {
    const f = fixture();
    const checkout = f.worktree(path.join(f.root, "linked"), "feature/shared");
    const nested = path.join(checkout, "nested");
    mkdirSync(nested);
    f.git(nested, "init", "--quiet", "--template=", "-b", "main");
    const facts = readCatalogCheckoutFacts({
      codexHome: f.codexHome,
      workspaces: [{ id: "main", path: f.repo }],
      directories: [path.join(checkout, "src"), path.join(nested, "src"), checkout].map((cwd) => ({
        cwd,
        git_origin_url: null,
      })),
    });
    expect(facts.sessions[0]).toMatchObject({ branch: "feature/shared", path: checkout });
    expect(facts.sessions[1]).toBeNull();
    expect(facts.sessions[2]).toBe(facts.sessions[0]);
  });

  it("recognizes the main checkout and linked worktrees inside and outside the repository", () => {
    const f = fixture();
    const outside = f.worktree(path.join(f.root, "repo-worktrees", "feature"), "feature/outside");
    const codex = f.worktree(path.join(f.codexHome, "worktrees", "a1b2", "repo"), "codex/task");
    const claude = f.worktree(path.join(f.repo, ".claude", "worktrees", "tidy"), "claude/tidy");
    const snapshot = new CheckoutSnapshot(
      [
        { id: "main", path: f.repo },
        { id: "outside", path: outside },
        { id: "codex", path: codex },
      ],
      f.codexHome,
    );
    expect(snapshot.workspace("main")).toEqual({
      repository_group_id: f.group,
      kind: "primary",
      primary_path: f.repo,
      name: null,
      branch: "main",
      status: "present",
    });
    expect(snapshot.workspace("outside")).toMatchObject({
      repository_group_id: f.group,
      kind: "worktree",
      primary_path: f.repo,
      name: "feature",
      branch: "feature/outside",
    });
    expect(snapshot.workspace("codex")).toMatchObject({ kind: "worktree", name: "a1b2" });
    expect(snapshot.session(path.join(f.repo, "src"))).toBeNull();
    expect(snapshot.session(path.join(codex, "apps", "web"))).toEqual({
      repository_group_id: f.group,
      name: "a1b2",
      path: codex,
      branch: "codex/task",
      status: "present",
    });
    expect(snapshot.session(claude)).toMatchObject({
      repository_group_id: f.group,
      name: "tidy",
      branch: "claude/tidy",
      status: "present",
    });
  });

  it("reports a detached worktree by its short commit", () => {
    const f = fixture();
    const head = f.git(f.repo, "rev-parse", "HEAD");
    const detached = path.join(f.root, "detached");
    f.git(f.repo, "worktree", "add", "--quiet", "--detach", detached);
    expect(new CheckoutSnapshot([], f.codexHome).session(detached)?.branch).toBe(head.slice(0, 7));
  });

  it("marks a worktree git still records but whose folder is gone as deleted", () => {
    const f = fixture();
    const outside = f.worktree(path.join(f.root, "repo-worktrees", "gone"), "gone");
    rmSync(outside, { recursive: true, force: true });
    const snapshot = new CheckoutSnapshot([{ id: "main", path: f.repo }], f.codexHome);
    expect(snapshot.session(path.join(outside, "pkg"))).toEqual({
      repository_group_id: f.group,
      name: "gone",
      path: outside,
      branch: "gone",
      status: "deleted",
    });
  });

  it("places a pruned Codex worktree by the thread's origin remote", () => {
    const f = fixture();
    const codex = f.worktree(path.join(f.codexHome, "worktrees", "h2", "repo"), "codex/h2");
    rmSync(path.dirname(codex), { recursive: true, force: true });
    f.git(f.repo, "worktree", "prune");
    const snapshot = new CheckoutSnapshot([{ id: "main", path: f.repo }], f.codexHome);
    expect(snapshot.session(codex)).toBeNull();
    expect(snapshot.session(codex, "https://example.invalid/team/repo.git")).toEqual({
      repository_group_id: f.group,
      name: "h2",
      path: codex,
      branch: null,
      status: "deleted",
    });
    expect(snapshot.session(codex, "https://example.invalid/team/other.git")).toBeNull();
  });

  it("leaves a deleted Codex worktree unplaced when two clones share its remote", () => {
    const f = fixture();
    const clone = path.join(f.root, "clone");
    f.git(f.root, "clone", "--quiet", f.repo, clone);
    f.git(clone, "remote", "set-url", "origin", "https://example.invalid/team/repo");
    const missing = path.join(f.codexHome, "worktrees", "h3", "repo");
    const snapshot = new CheckoutSnapshot(
      [
        { id: "main", path: f.repo },
        { id: "clone", path: clone },
      ],
      f.codexHome,
    );
    expect(snapshot.session(missing, "https://example.invalid/team/repo.git")).toBeNull();
  });

  it("places a deleted Claude worktree inside its repository", () => {
    const f = fixture();
    const claude = f.worktree(path.join(f.repo, ".claude", "worktrees", "old"), "claude/old");
    rmSync(claude, { recursive: true, force: true });
    f.git(f.repo, "worktree", "prune");
    expect(new CheckoutSnapshot([], f.codexHome).session(claude)).toMatchObject({
      repository_group_id: f.group,
      name: "old",
      status: "deleted",
    });
  });

  it("keeps the stored group of a registered worktree whose folder is gone", () => {
    const f = fixture();
    const outside = f.worktree(path.join(f.root, "repo-worktrees", "kept"), "kept");
    const stored = new CheckoutSnapshot([{ id: "w", path: outside }], f.codexHome).workspace("w");
    rmSync(outside, { recursive: true, force: true });
    f.git(f.repo, "worktree", "prune");
    const snapshot = new CheckoutSnapshot(
      [
        { id: "main", path: f.repo, repository_group_id: f.group },
        { id: "w", path: outside, repository_group_id: stored?.repository_group_id },
      ],
      f.codexHome,
    );
    expect(snapshot.workspace("w")).toEqual({
      repository_group_id: f.group,
      kind: "worktree",
      primary_path: f.repo,
      name: "kept",
      branch: null,
      status: "deleted",
    });
    expect(
      new CheckoutSnapshot([{ id: "w", path: outside }], f.codexHome).workspace("w"),
    ).toBeNull();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports unreadable Codex worktree metadata as unknown",
    () => {
      const f = fixture();
      const locked = path.join(f.root, "locked");
      const codex = path.join(f.codexHome, "worktrees", "h9", "repo");
      mkdirSync(locked);
      mkdirSync(path.dirname(codex), { recursive: true });
      renameSync(f.worktree(path.join(locked, "repo"), "locked"), codex);
      writeFileSync(path.join(codex, ".git"), `gitdir: ${path.join(locked, "missing")}\n`);
      chmodSync(locked, 0);
      expect(new CheckoutSnapshot([], f.codexHome).session(codex)).toMatchObject({
        name: "h9",
        status: "unknown",
      });
    },
  );

  it("ignores directories that are not git repositories", () => {
    const f = fixture();
    const plain = path.join(f.root, "plain");
    mkdirSync(plain);
    const snapshot = new CheckoutSnapshot([{ id: "plain", path: plain }], f.codexHome);
    expect(snapshot.workspace("plain")).toBeNull();
    expect(snapshot.session(plain)).toBeNull();
    expect(snapshot.session("relative/path")).toBeNull();
  });

  it("marks catalog rows through their own or their indexed session's directory", () => {
    const f = fixture();
    const codex = f.worktree(path.join(f.codexHome, "worktrees", "z9", "repo"), "codex/z9");
    const directories = new Map([
      ["native-worktree", { cwd: codex, git_origin_url: null }],
      ["native-main", { cwd: f.repo, git_origin_url: null }],
    ]);
    const requested: string[][] = [];
    const checkouts = catalogCheckouts(
      {
        listWorkspaces: () => [{ id: "main", path: f.repo, repository_group_id: f.group }],
        sessions: {
          directories: (ids) => {
            requested.push([...ids]);
            return directories;
          },
        },
      },
      { CODEX_HOME: f.codexHome },
    );
    expect(checkouts.workspaces([{ id: "main" }, { id: "other" }])).toEqual([
      { id: "main", checkout: expect.objectContaining({ kind: "primary", branch: "main" }) },
      { id: "other" },
    ]);
    const rows = checkouts.sessions([
      { id: "native-worktree" },
      { id: "managed", indexedSessionIds: ["native-worktree"] },
      { id: "claude-managed", indexedSessionId: "native-worktree" },
      { id: "native-main" },
      { id: "unindexed" },
    ]);
    expect(rows.map((row) => (row as { worktree?: { name: string } }).worktree?.name)).toEqual([
      "z9",
      "z9",
      "z9",
      undefined,
      undefined,
    ]);
    expect(requested[0]).toEqual(
      expect.arrayContaining(["native-worktree", "managed", "native-main", "unindexed"]),
    );
  });

  it("normalizes remotes and briefly reuses a snapshot for the same workspaces", () => {
    expect(normalizeOrigin(" https://example.invalid/a/b.git/ ")).toBe(
      "https://example.invalid/a/b",
    );
    let now = 0;
    const checkouts = new GitCheckouts(1000, () => now);
    const first = checkouts.snapshot([{ id: "a", path: "/missing" }], "/codex");
    expect(checkouts.snapshot([{ id: "a", path: "/missing" }], "/codex")).toBe(first);
    expect(checkouts.snapshot([{ id: "b", path: "/missing" }], "/codex")).not.toBe(first);
    now = 5000;
    expect(checkouts.snapshot([{ id: "b", path: "/missing" }], "/codex")).not.toBe(first);
  });
});
