// @vitest-environment node
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CodexCatalogCache } from "../../../packages/backend/src/agents/codex/codex-catalog-cache";
import {
  CODEX_FOLLOWER_READ_MODEL_SETTINGS,
  CodexFollowerConnection,
} from "../../../packages/backend/src/agents/codex/codex-follower-connection";
import { saveManagedRecord } from "../../../packages/backend/src/managed-ledger";
import { acquirePortableFileLease } from "../../../packages/backend/src/managed-session-lock";
import { cleanups, fixture, nativeId } from "./fixtures/codex-auto-continue";
import { withDestination } from "./fixtures/codex-read-delivery-destination";

const supportedModel = { model: "model-a", isDefault: true };
const liveSettings = (available: boolean) => ({
  status: 200,
  body: { executionMode: "codex-follower", features: { settings: { available } } },
});
const retired = { status: 409, body: { error: "session-unavailable" } };

function settingsFixture() {
  const realTime = Date.now;
  let elapsed = 0;
  const now = vi.spyOn(Date, "now").mockImplementation(() => realTime() + elapsed);
  const f = fixture(true);
  const executable = join(f.root, "tools", "Codex.app", "Contents", "Resources", "codex");
  mkdirSync(dirname(executable), { recursive: true });
  writeFileSync(executable, "catalog-program fixture");
  chmodSync(executable, 0o700);
  saveManagedRecord(f.root, {
    id: f.summary.id,
    title: f.summary.title,
    cwd: f.workspace,
    workspace: f.workspace,
    workspace_id: f.summary.workspace_id,
    home: f.home,
    native_id: nativeId,
    created_at: "2026-12-23T00:00:00.000Z",
    adopted: true,
    released: false,
    archived: false,
  });
  const locks = join(f.home, "thread-writer-locks");
  mkdirSync(locks);
  cleanups.push(acquirePortableFileLease(join(locks, nativeId + ".lock")));
  let effort = "low";
  let provider = "openai";
  let models: unknown = { data: [supportedModel] };
  f.intercept((method) => {
    if (method === "config/read") return { config: { model_provider: provider } };
    if (method === "model/list") return models;
  });
  const snapshot = {
    type: "broadcast",
    sourceClientId: "fixture-owner",
    method: "thread-stream-state-changed",
    version: 11,
    params: {
      conversationId: nativeId,
      hostId: "local",
      change: {
        type: "snapshot",
        revision: 1,
        conversationState: {
          id: nativeId,
          hostId: "local",
          cwd: f.workspace,
          requests: [],
          threadRuntimeStatus: { type: "idle" },
          latestModel: "model-a",
          latestReasoningEffort: "low",
          modelProvider: "openai",
          turns: [],
        },
      },
    },
  };
  let connected = true;
  const frames: unknown[] = [];
  f.follower.mockRestore();
  vi.spyOn(CodexFollowerConnection, "supported").mockReturnValue(true);
  vi.spyOn(CodexFollowerConnection, "connectInstalled").mockResolvedValue({
    get connected() {
      return connected;
    },
    endpoint: join(f.home, "ipc", "ipc.sock"),
    clientId: "fixture-follower",
    desktopVersion: "26.1121.1",
    supportsThreadSettings: true,
    settingsCatalogExecutable: executable,
    get hasPendingMessages() {
      return frames.length > 0;
    },
    async broadcast(_method: string, params: { following?: boolean }) {
      if (params.following) frames.push(snapshot);
    },
    async request(method: string) {
      return {
        method,
        handledByClientId: "fixture-owner",
        result:
          method === CODEX_FOLLOWER_READ_MODEL_SETTINGS
            ? { settings: { model: "model-a", reasoningEffort: effort, modelProvider: "openai" } }
            : {},
      };
    },
    async receive() {
      return frames.shift() ?? null;
    },
    onReadable() {
      return () => {};
    },
    disconnect() {
      connected = false;
    },
  } as unknown as CodexFollowerConnection);

  return {
    ...f,
    executable,
    setEffort(value: string) {
      effort = value;
    },
    setCatalog(value: unknown, selectedProvider = "openai") {
      provider = selectedProvider;
      models = value;
    },
    advanceCatalogAge() {
      elapsed += 301_000;
    },
    restoreClock() {
      now.mockRestore();
    },
    current: () =>
      f.web.managedQuery({
        operation: "capabilities",
        sessionId: f.summary.id,
        experimentalEnabled: true,
      }),
  };
}

describe.each(["paired HTTP", "paired WebSocket", "desktop direct"] as const)(
  "protected follower settings via %s",
  (transport) => {
    it.each(
      (["read", "prepare", "handoff"] as const).flatMap((stage) =>
        (["managed", "codex"] as const).map((route) => ({ stage, route })),
      ),
    )("binds the actual catalog executable at $stage on $route", async ({ stage, route }) => {
      const f = settingsFixture();
      const parked = f.executable + ".parked";
      let action: (() => void) | undefined;
      await withDestination(
        f,
        transport,
        (when) => {
          if (when !== stage || !action) return;
          const change = action;
          action = undefined;
          change();
        },
        async (read) => {
          const target = "/" + route + "/capabilities?sessionId=" + f.summary.id;
          const cap = () => read(target);
          const healthy = await cap();
          expect(healthy).toMatchObject(liveSettings(true));
          expect(JSON.stringify(healthy)).not.toContain(f.root);
          action = () => writeFileSync(join(dirname(f.executable), "unrelated"), "unrelated");
          expect(await cap()).toMatchObject(liveSettings(true));
          action = () => renameSync(f.executable, parked);
          expect(await cap()).toEqual(retired);
          expect(action).toBeUndefined();
          expect(await cap()).toMatchObject(liveSettings(false));
          action = () => renameSync(parked, f.executable);
          expect(await cap()).toEqual(retired);
          expect(action).toBeUndefined();
          expect(await cap()).toMatchObject(liveSettings(true));
          expect(f.methods).not.toContain("turn/start");
        },
      );
    });

    it.each(["read", "prepare"] as const)(
      "retires changed and restored settings readback after %s",
      async (stage) => {
        const f = settingsFixture();
        let action: (() => Promise<void>) | undefined;
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage || !action) return;
            const change = action;
            action = undefined;
            return change();
          },
          async (read) => {
            const cap = () => read("/managed/capabilities?sessionId=" + f.summary.id);
            expect(await cap()).toMatchObject(liveSettings(true));
            action = async () => {
              expect(await f.current()).toMatchObject(liveSettings(true).body);
            };
            expect(await cap()).toMatchObject(liveSettings(true));
            action = async () => {
              f.setEffort("high");
              expect(await f.current()).toMatchObject(liveSettings(false).body);
              f.setEffort("low");
              expect(await f.current()).toMatchObject(liveSettings(true).body);
            };
            expect(await cap()).toEqual(retired);
            expect(action).toBeUndefined();
            expect(await cap()).toMatchObject(liveSettings(true));
            expect(f.methods).not.toContain("turn/start");
          },
        );
      },
    );
  },
);

it.each(["empty", "provider-change", "same", "failed"] as const)(
  "carries the published catalog refresh outcome across PREPARE: %s",
  async (outcome) => {
    const f = settingsFixture();
    const entered = Promise.withResolvers<void>();
    const result = Promise.withResolvers<unknown>();
    const published = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<void>();
    let refreshing = false;
    const readCatalog = CodexCatalogCache.prototype.read;
    vi.spyOn(CodexCatalogCache.prototype, "read").mockImplementation(
      function (this: CodexCatalogCache<unknown>, key, load, publish) {
        return readCatalog.call(
          this,
          key,
          () =>
            load().catch((error: unknown) => {
              if (refreshing) failed.resolve();
              throw error;
            }),
          publish &&
            ((store) =>
              publish(() => {
                store();
                if (refreshing) published.resolve();
              })),
        );
      },
    );
    const version = outcome !== "provider-change" ? "openai" : "fixture-alternate-provider";
    await withDestination(
      f,
      "paired HTTP",
      (when) => {
        if (when !== "prepare" || !refreshing) return;
        return (async () => {
          await entered.promise;
          if (outcome === "failed") {
            result.resolve(Promise.reject(new Error("fixture catalog refresh failed")));
            await failed.promise;
          } else {
            result.resolve({ data: outcome === "empty" ? [] : [supportedModel] });
            await published.promise;
          }
          refreshing = false;
          if (outcome !== "failed")
            expect(await f.current()).toMatchObject(liveSettings(outcome === "same").body);
        })();
      },
      async (read) => {
        const cap = () => read("/managed/capabilities?sessionId=" + f.summary.id);
        expect(await cap()).toMatchObject(liveSettings(true));
        f.advanceCatalogAge();
        refreshing = true;
        f.intercept((method) => {
          if (method === "config/read") return { config: { model_provider: version } };
          if (method === "model/list") {
            entered.resolve();
            return result.promise;
          }
        });
        const delivered = await cap();
        f.restoreClock();
        const available = outcome === "same" || outcome === "failed";
        if (available) expect(delivered).toMatchObject(liveSettings(true));
        else expect(delivered).toEqual(retired);
        expect(await cap()).toMatchObject(liveSettings(available));
        expect(f.methods.filter((method) => method === "model/list")).toHaveLength(2);
      },
    );
  },
);

it.each(["auth.json", "config.toml"] as const)(
  "retires the catalog input when %s changes at handoff",
  async (name) => {
    const f = settingsFixture();
    let armed = false;
    await withDestination(
      f,
      "desktop direct",
      (stage) => {
        if (stage !== "handoff" || !armed) return;
        armed = false;
        writeFileSync(join(f.home, name), "fixture replacement");
      },
      async (read) => {
        const cap = () => read("/managed/capabilities?sessionId=" + f.summary.id);
        expect(await cap()).toMatchObject(liveSettings(true));
        armed = true;
        expect(await cap()).toEqual(retired);
        expect(armed).toBe(false);
        expect(await cap()).toMatchObject(liveSettings(true));
      },
    );
  },
);

it("retires a failed initial catalog after the first successful read", async () => {
  const f = settingsFixture();
  f.setCatalog(new Error("fixture initial catalog unavailable"));
  let armed = false;
  await withDestination(
    f,
    "paired HTTP",
    (when) => {
      if (when !== "prepare" || !armed) return;
      armed = false;
      f.setCatalog({ data: [supportedModel] });
      return f.current().then((current) => {
        expect(current).toMatchObject(liveSettings(true).body);
      });
    },
    async (read) => {
      const cap = () => read("/managed/capabilities?sessionId=" + f.summary.id);
      expect(await cap()).toMatchObject(liveSettings(false));
      armed = true;
      expect(await cap()).toEqual(retired);
      expect(armed).toBe(false);
      expect(await cap()).toMatchObject(liveSettings(true));
    },
  );
});
