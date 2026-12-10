import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ClaudeSessionOwnerProbe } from "../../../packages/backend/src/agents/claude/claude-session-owner";
import * as records from "../../../packages/backend/src/agents/claude/claude-managed-record";
import { recordClaudeWriterCleanup } from "../../../packages/backend/src/agents/claude/claude-writer-cleanup";
import { TypeScriptBackend } from "../../../packages/backend/src/index";
import * as macSystem from "../../../packages/backend/src/mac-boot-identity";
import { acquirePortableFileLease } from "../../../packages/backend/src/managed-session-lock";
import { McpHub } from "../../../packages/backend/src/mcp-hub";
import { RemoteAgent } from "../../../packages/backend/src/remote-agent";
import { BackendStore } from "../../../packages/backend/src/store";

afterEach(() => vi.restoreAllMocks());

it.skipIf(process.platform !== "darwin")(
  "recovers local boot-only fences at startup without opening the conversation or rebooting",
  async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "claude-startup-boot-")));
    const dataDir = path.join(root, "data");
    const metadata = path.join(dataDir, "claude-managed");
    const home = path.join(root, "claude");
    const workspace = path.join(root, "workspace");
    const bin = path.join(root, "bin");
    for (const dir of [metadata, home, workspace, bin]) mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dataDir, "preferences.json"),
      JSON.stringify({ session_index_enabled: false, session_content_search_enabled: false }),
    );
    const store = new BackendStore(path.join(dataDir, "agentkib.db"));
    try {
      store.sql.run(
        "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
        "workspace",
        workspace,
        "Fixture",
        "healthy",
        new Date().toISOString(),
      );
    } finally {
      store.close();
    }
    const owner = vi
      .spyOn(ClaudeSessionOwnerProbe.prototype, "check")
      .mockResolvedValue({ kind: "idle" });
    const firstBoot = { machine: "a".repeat(64), boot: "b".repeat(64) };
    const boot = vi.spyOn(macSystem, "macBootIdentity").mockReturnValue(firstBoot);
    vi.spyOn(McpHub.prototype, "start").mockResolvedValue();
    vi.spyOn(RemoteAgent.prototype, "start").mockResolvedValue();

    const fixtureRecord = (revision: number) => {
      const id = randomUUID();
      const record = records.claudeAdoptedRecord(
        id,
        null,
        { workspaceId: "workspace", workspace, nativeId: id, fingerprint: null },
        revision,
        { registeredWorkspace: () => workspace, home: () => home, nativeTitle: () => null },
      );
      record.snapshot = {
        ...record.snapshot,
        status: "outcome-unknown",
        reason: "Claude process cleanup unconfirmed: owned root exited before frozen capture",
        sendEnabled: false,
        stopEnabled: false,
      };
      return record;
    };
    const old = fixtureRecord(3);
    const bootOnly = fixtureRecord(10);
    recordClaudeWriterCleanup(bootOnly, {
      cleanupEvidence: undefined,
      cleanupExitObservation: null,
      isRetiring: false,
    });
    const busy = fixtureRecord(4);
    const future = { ...fixtureRecord(5), writerCleanup: { version: 9, unchanged: true } };
    const stale = {
      ...fixtureRecord(6),
      writerCleanup: {
        version: 1,
        scope: "old-scope",
        system: { ...firstBoot, boot: "d".repeat(64) },
      },
    };
    const unscopedMachine = {
      ...fixtureRecord(7),
      writerCleanup: { version: 1, scope: "old-scope" },
    };
    const foreign = {
      ...fixtureRecord(8),
      writerCleanup: { ...stale.writerCleanup, system: { ...firstBoot, machine: "e".repeat(64) } },
    };
    const unrelated = fixtureRecord(9);
    unrelated.snapshot.reason = "control-outcome-unconfirmed";
    const file = (id: string) => path.join(metadata, `${id}.json`);
    for (const record of [old, bootOnly, busy, future, stale, unscopedMachine, foreign, unrelated])
      writeFileSync(file(record.id), JSON.stringify(record), { mode: 0o600 });
    const unlock = acquirePortableFileLease(path.join(metadata, `${busy.id}.lock`));
    const read = (id: string) => JSON.parse(readFileSync(file(id), "utf8"));
    const start = () =>
      new TypeScriptBackend({
        HOME: root,
        USERPROFILE: root,
        CLAUDE_CONFIG_DIR: home,
        CODEX_HOME: path.join(root, "codex"),
        PATH: bin,
      });
    const initialize = (backend: TypeScriptBackend) =>
      backend.handleAsync({
        jsonrpc: "2.0",
        id: 1,
        method: "backend.initialize",
        params: { dataDir },
      });
    const backend = start();
    const candidates = [old, bootOnly, stale, unscopedMachine];
    const settled = new Map(candidates.map(({ id }) => [id, Promise.withResolvers<void>()]));
    const save = records.writeClaudeRecord;
    vi.spyOn(records, "writeClaudeRecord").mockImplementation((...args) => {
      save(...args);
      const record = args[1];
      if (record.snapshot.status === "idle" && !record.writerCleanup)
        settled.get(record.id)?.resolve();
    });
    try {
      expect((await initialize(backend)).error).toBeUndefined();
      expect(read(old.id)).toMatchObject({
        snapshot: old.snapshot,
        writerCleanup: { version: 1, scope: expect.any(String), system: firstBoot },
      });
      expect(read(busy.id)).not.toHaveProperty("writerCleanup");
      expect(read(unrelated.id)).not.toHaveProperty("writerCleanup");
      expect(read(future.id)).toMatchObject({ writerCleanup: future.writerCleanup });

      expect(read(foreign.id).writerCleanup).toEqual(foreign.writerCleanup);
      const scopes = candidates.map(({ id, snapshot }) => {
        const current = read(id);
        expect(current.snapshot).toEqual(snapshot);
        expect(current.writerCleanup).toEqual({
          version: 1,
          scope: expect.stringMatching(/^[a-f0-9]{64}$/),
          system: firstBoot,
        });
        return current.writerCleanup.scope;
      });
      expect(new Set(scopes).size).toBe(candidates.length);
      expect(owner).not.toHaveBeenCalled();
      await Promise.all([...settled.values()].map(({ promise }) => promise));
      expect(boot).toHaveReturnedWith(firstBoot);
      for (const { id } of candidates) {
        expect(read(id)).not.toHaveProperty("writerCleanup");
        expect(owner.mock.calls.some(([nativeId]) => nativeId === id)).toBe(true);
      }
      expect(read(foreign.id).writerCleanup).toEqual(foreign.writerCleanup);
      expect(read(foreign.id).snapshot).toEqual(foreign.snapshot);
      expect(read(future.id).writerCleanup).toEqual(future.writerCleanup);
      expect(read(busy.id)).not.toHaveProperty("writerCleanup");
      expect(read(unrelated.id).snapshot).toEqual(unrelated.snapshot);
    } finally {
      try {
        await backend.closeAsync();
      } finally {
        unlock();
        rmSync(root, { recursive: true, force: true });
      }
    }
  },
  20_000,
);
