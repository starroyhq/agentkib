// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { CodexCatalogCache } from "../../../packages/backend/src/agents/codex/codex-catalog-cache";
import { CodexFollowerSettingsEvidence } from "../../../packages/backend/src/agents/codex/codex-follower-settings-evidence";
import { acquireCodexFollowerOperationLock } from "../../../packages/backend/src/agents/codex/codex-follower-operation-lock";
import {
  readDeliveryObservation,
  type ReadDeliveryObservation,
} from "../../../packages/backend/src/sessions/read-delivery-observation";
import { settingsFixture, supportedModel } from "./fixtures/codex-follower-settings";
import { withDestination } from "./fixtures/codex-read-delivery-destination";

const liveSettings = (available: boolean) => ({
  status: 200,
  body: { executionMode: "codex-follower", features: { settings: { available } } },
});
const retired = { status: 409, body: { error: "session-unavailable" } };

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

    it.each(
      (["read", "prepare"] as const).flatMap((stage) =>
        (["managed", "codex"] as const).flatMap((route) =>
          (["empty", "provider-change", "removed-model", "temporarily-failed"] as const).map(
            (change) => ({ stage, route, change }),
          ),
        ),
      ),
    )("shares forced catalog $change after $stage on $route", async ({ stage, route, change }) => {
      const f = settingsFixture();
      const selectable = { model: "model-b", isDefault: false };
      f.setCatalog({ data: [supportedModel, selectable] });
      const settingsState = () =>
        f.web.sessionProviderSettingsState({
          operation: "settings-state",
          sessionId: f.summary.id,
        });
      const stillAvailable = change !== "empty" && change !== "provider-change";
      let armed = false;
      await withDestination(
        f,
        transport,
        (when) => {
          if (when !== stage || !armed) return;
          armed = false;
          return (async () => {
            if (change === "temporarily-failed") f.setCatalog(new Error("fixture transient load"));
            else
              f.setCatalog(
                { data: change === "empty" ? [] : [supportedModel] },
                change === "provider-change" ? "other-provider" : "openai",
              );
            const prior = await f.live();
            const form = await settingsState();
            const rejection = await f.web.managedControl({
              operation: "settings",
              sessionId: f.summary.id,
              requestId: randomUUID(),
              deviceId: "fixture",
              runtimeBootId: prior.runtimeBootId,
              expectedRevision: prior.revision,
              expectedSettingsScope: form.writeScope,
              experimentalEnabled: true,
              model: "model-b",
            });
            expect(rejection).toMatchObject({
              accepted: false,
              controlOutcome: "not-dispatched",
              ...(change !== "temporarily-failed" && {
                reason:
                  change === "provider-change"
                    ? "follower-operation-unverified"
                    : "unsupported-model",
              }),
            });
            expect(f.methods.filter((method) => method === "model/list")).toHaveLength(2);
          })();
        },
        async (read) => {
          const cap = () => read("/" + route + "/capabilities?sessionId=" + f.summary.id);
          expect(await cap()).toMatchObject(liveSettings(true));
          expect(await settingsState()).toMatchObject({
            models: [{ id: "model-a" }, { id: "model-b" }],
          });
          armed = true;
          const held = await cap();
          expect(armed).toBe(false);
          if (stillAvailable) expect(held).toMatchObject(liveSettings(true));
          else expect(held).toEqual(retired);
          expect(await cap()).toMatchObject(liveSettings(stillAvailable));
          const form = await settingsState();
          if (stillAvailable)
            expect(form).toMatchObject({
              models:
                change === "removed-model"
                  ? [{ id: "model-a" }]
                  : [{ id: "model-a" }, { id: "model-b" }],
              settings: { writable: { model: true } },
            });
          else {
            expect(form).not.toHaveProperty("models");
            expect(form).toMatchObject({ settings: { writable: { model: { available: false } } } });
          }
          expect(f.methods.filter((method) => method === "model/list")).toHaveLength(2);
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
    const modelEntered = Promise.withResolvers<void>();
    const finishModel = Promise.withResolvers<unknown>();
    const duringModel = Promise.withResolvers<unknown>();
    void finishModel.promise.catch(() => {});
    let refreshing = false;
    const readCatalog = CodexCatalogCache.prototype.read;
    vi.spyOn(CodexCatalogCache.prototype, "read").mockImplementation(
      function (this: CodexCatalogCache<unknown>, key, load, publish) {
        return readCatalog.call(
          this,
          key,
          (observed) =>
            load(observed).catch((error: unknown) => {
              if (refreshing) failed.resolve();
              throw error;
            }),
          publish &&
            ((store, value) =>
              publish(() => {
                store();
                if (refreshing) published.resolve();
              }, value)),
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
          } else if (outcome === "provider-change") {
            result.resolve({ config: { model_provider: version } });
            await modelEntered.promise;
            try {
              duringModel.resolve(await f.current());
            } finally {
              finishModel.reject(new Error("fixture model load failed later"));
              await failed.promise;
              refreshing = false;
            }
            return;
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
          if (method === "config/read") {
            if (outcome !== "provider-change") return { config: { model_provider: version } };
            entered.resolve();
            return result.promise;
          }
          if (method === "model/list") {
            if (outcome === "provider-change") {
              modelEntered.resolve();
              return finishModel.promise;
            }
            entered.resolve();
            return result.promise;
          }
        });
        const delivered = await cap();
        f.restoreClock();
        if (outcome === "provider-change") {
          // The config already contradicts the old capability while listing is still pending.
          expect(await duringModel.promise).toMatchObject(liveSettings(false).body);
        }
        const available = outcome === "same" || outcome === "failed";
        if (available) expect(delivered).toMatchObject(liveSettings(true));
        else expect(delivered).toEqual(retired);
        expect(await cap()).toMatchObject(liveSettings(available));
        expect(f.methods.filter((method) => method === "model/list")).toHaveLength(2);
      },
    );
  },
);

it("reloads a model catalog after the physical cwd is replaced", async () => {
  const f = settingsFixture();
  const initial = await f.web.sessionProviderSettingsState({
    operation: "settings-state",
    sessionId: f.summary.id,
  });
  expect(initial.models).toMatchObject([{ id: "model-a" }]);
  const parked = f.workspace + ".old";
  renameSync(f.workspace, parked);
  mkdirSync(f.workspace);
  f.setCatalog({ data: [] });

  const refreshed = await f.web.sessionProviderSettingsState({
    operation: "settings-state",
    sessionId: f.summary.id,
  });
  expect(refreshed).not.toHaveProperty("models");
  expect(refreshed).toMatchObject({ settings: { writable: { model: { available: false } } } });
  expect(f.methods.filter((method) => method === "model/list")).toHaveLength(2);
});

it("keeps a catalog source valid when an unrelated cwd file changes", async () => {
  const f = settingsFixture();
  const initial = await f.web.sessionProviderSettingsState({
    operation: "settings-state",
    sessionId: f.summary.id,
  });
  expect(initial.models).toMatchObject([{ id: "model-a" }]);
  writeFileSync(join(f.workspace, "ordinary.txt"), "unrelated");
  const current = await f.web.sessionProviderSettingsState({
    operation: "settings-state",
    sessionId: f.summary.id,
  });
  expect(current.models).toMatchObject([{ id: "model-a" }]);
  expect(f.methods.filter((method) => method === "model/list")).toHaveLength(1);
});

it("invalidates all sources sharing HOME config while isolating project config", async () => {
  const f = settingsFixture();
  const evidence = new CodexFollowerSettingsEvidence(f.root, {
    requestMany: async () => [{ config: { model_provider: "openai" } }, { data: [supportedModel] }],
  });
  const first = evidence.source({
    executable: f.executable,
    home: f.home,
    cwd: f.workspace,
    settings: { modelProvider: "openai" },
  });
  const otherWorkspace = join(f.root, "other-project");
  mkdirSync(join(otherWorkspace, ".codex"), { recursive: true });
  const second = evidence.source({
    executable: f.executable,
    home: f.home,
    cwd: otherWorkspace,
    settings: { modelProvider: "openai" },
  });
  expect(evidence.matches(first, first.request)).toBe(true);
  writeFileSync(join(otherWorkspace, ".codex", "config.toml"), "project-only");
  const isolated = evidence.source({ ...second.request });
  expect(evidence.matches(first, first.request)).toBe(true);
  expect(evidence.matches(second, second.request)).toBe(false);
  expect(isolated.key).not.toBe(second.key);

  writeFileSync(join(f.home, "config.toml"), "shared-home");
  const changed = evidence.source({ ...second.request });
  expect(changed.key).not.toBe(second.key);
  expect(evidence.matches(first, first.request)).toBe(false);
  expect(evidence.matches(second, second.request)).toBe(false);
});

it("invalidates sources that reach the same config through a physical alias", async () => {
  const f = settingsFixture();
  const homeConfig = join(f.home, "config.toml");
  writeFileSync(homeConfig, "initial");
  const otherWorkspace = join(f.root, "aliased-project");
  mkdirSync(join(otherWorkspace, ".codex"), { recursive: true });
  symlinkSync(homeConfig, join(otherWorkspace, ".codex", "config.toml"));
  const evidence = new CodexFollowerSettingsEvidence(f.root, {
    requestMany: async () => [{ config: { model_provider: "openai" } }, { data: [supportedModel] }],
  });
  const request = (cwd: string) => ({
    executable: f.executable,
    home: f.home,
    cwd,
    settings: { modelProvider: "openai" as const },
  });
  const first = evidence.source(request(f.workspace));
  const second = evidence.source(request(otherWorkspace));
  // Change the size as well as the contents so the fixture is deterministic on
  // filesystems whose timestamp resolution is coarser than this test turn.
  writeFileSync(homeConfig, "changed-config");
  const changed = evidence.source(request(otherWorkspace));
  expect(evidence.matches(first, first.request)).toBe(false);
  expect(evidence.matches(second, second.request)).toBe(false);
});

it.skipIf(process.platform !== "darwin")("uses the native follower lock on macOS", () => {
  const root = mkdtempSync(join(tmpdir(), "ak-codex-lock-test-"));
  try {
    const endpoint = join(root, "ipc.sock");
    const release = acquireCodexFollowerOperationLock(endpoint, "fixture-thread");
    expect(() => acquireCodexFollowerOperationLock(endpoint, "fixture-thread")).toThrow();
    release();
    const next = acquireCodexFollowerOperationLock(endpoint, "fixture-thread");
    next();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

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

it("serializes forced preflight after an in-flight same-key refresh and uses its own response", async () => {
  const f = settingsFixture();
  const selectable = { model: "model-b", isDefault: false };
  f.setCatalog({ data: [supportedModel, selectable] });
  expect(await f.current()).toMatchObject(liveSettings(true).body);
  const form = await f.web.sessionProviderSettingsState({
    operation: "settings-state",
    sessionId: f.summary.id,
  });
  const live = await f.live();
  const entered = Promise.withResolvers<void>();
  const pendingResponse = Promise.withResolvers<unknown>();
  const queued = Promise.withResolvers<void>();
  const refresh = CodexCatalogCache.prototype.refresh;
  vi.spyOn(CodexCatalogCache.prototype, "refresh").mockImplementation(
    function (this: CodexCatalogCache<unknown>, key, load, publish) {
      queued.resolve();
      return refresh.call(this, key, load, publish);
    },
  );
  f.advanceCatalogAge();
  let samples = 0;
  f.intercept((method) => {
    if (method === "config/read") return { config: { model_provider: "openai" } };
    if (method === "model/list") {
      if (++samples === 1) {
        entered.resolve();
        return pendingResponse.promise;
      }
      return { data: [] };
    }
  });
  try {
    expect(await f.current()).toMatchObject(liveSettings(true).body);
    await entered.promise;
    const writing = f.web.managedControl({
      operation: "settings",
      sessionId: f.summary.id,
      requestId: randomUUID(),
      deviceId: "fixture",
      runtimeBootId: live.runtimeBootId,
      expectedRevision: live.revision,
      expectedSettingsScope: form.writeScope,
      experimentalEnabled: true,
      model: "model-b",
    });
    await Promise.race([
      queued.promise,
      writing.then((result) => {
        throw new Error(
          `Forced preflight did not join the publish order: ${JSON.stringify(result)}`,
        );
      }),
    ]);
    expect(samples).toBe(1);
    pendingResponse.resolve({ data: [supportedModel, selectable] });
    expect(await writing).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "unsupported-model",
    });
    expect(samples).toBe(2);
    expect(await f.current()).toMatchObject(liveSettings(false).body);
    expect(f.methods).not.toContain("turn/start");
  } finally {
    pendingResponse.resolve({ data: [supportedModel] });
    f.restoreClock();
  }
});

it("retires every matching thread and preserves other keys and live evidence across catalog eviction", async () => {
  const f = settingsFixture();
  const input = {
    executable: f.executable,
    home: f.home,
    cwd: f.workspace,
    settings: { modelProvider: "openai" },
  };
  const lists = new Map<string, (typeof supportedModel)[]>();
  const requestMany = vi.fn(async (_executable: string, cwd: string) => [
    { config: { model_provider: "openai" } },
    { data: lists.get(cwd) ?? [supportedModel] },
  ]);
  const catalog = new CodexFollowerSettingsEvidence(f.root, { requestMany });
  const read = async (cwd: string, sessionId: string) => {
    const observed: ReadDeliveryObservation = {};
    const bridge = {
      async readModelSettings(sample?: () => void) {
        sample?.();
        return { model: "model-a", effort: "low", modelProvider: "openai" };
      },
    };
    const [, models] = await readDeliveryObservation.run(observed, () =>
      catalog.capture(catalog.source({ ...input, cwd }), bridge, sessionId)(),
    );
    expect(observed.settings).toBeDefined();
    return { models, current: () => observed.settings?.current() };
  };
  const other = join(f.root, "catalog-other");
  mkdirSync(other);
  const first = await read(input.cwd, "thread-one");
  const second = await read(input.cwd, "thread-two");
  const independent = await read(other, "another-source");
  expect(requestMany).toHaveBeenCalledTimes(2);
  expect(first.models).toMatchObject([{ id: "model-a" }]);
  expect(second.models).toMatchObject([{ id: "model-a" }]);
  for (let i = 0; i < 32; i++) {
    const cwd = join(f.root, `catalog-evict-${i}`);
    mkdirSync(cwd);
    await catalog.refresh(catalog.source({ ...input, cwd }));
  }
  expect(first.current()).toBe(true);
  expect(second.current()).toBe(true);
  expect(independent.current()).toBe(true);
  lists.set(input.cwd, []);
  expect((await catalog.refresh(catalog.source(input))).models).toEqual([]);
  expect(first.current()).toBe(false);
  expect(second.current()).toBe(false);
  expect(independent.current()).toBe(true);
  const empty = await read(input.cwd, "thread-one");
  expect(empty.models).toEqual([]);
  expect(empty.current()).toBe(true);

  lists.delete(input.cwd);
  expect((await catalog.refresh(catalog.source(input))).models).toMatchObject([{ id: "model-a" }]);
  expect(empty.current()).toBe(false);
  expect(first.current()).toBe(false);
  expect(second.current()).toBe(false);
  expect(independent.current()).toBe(true);
});

it("discards a late refresh from a replaced source without poisoning a fresh physical generation", async () => {
  const f = settingsFixture();
  const input = {
    executable: f.executable,
    home: f.home,
    cwd: f.workspace,
    settings: { modelProvider: "openai" },
  };
  const blocked = Promise.withResolvers<void>();
  const old = Promise.withResolvers<unknown[]>();
  const healthy = [{ config: { model_provider: "openai" } }, { data: [supportedModel] }];
  const server = { requestMany: vi.fn(async () => [...healthy]) };
  const catalog = new CodexFollowerSettingsEvidence(f.root, server);
  const first = catalog.source(input);
  expect((await catalog.refresh(first)).models).toMatchObject([{ id: "model-a" }]);
  server.requestMany.mockImplementationOnce(() => {
    blocked.resolve();
    return old.promise;
  });
  const late = catalog.refresh(first);
  try {
    await blocked.promise;
    const config = join(f.home, "config.toml");
    writeFileSync(config, "new source edition");
    expect((await catalog.refresh(catalog.source(input))).models).toMatchObject([
      { id: "model-a" },
    ]);
    old.resolve([{ config: { model_provider: "openai" } }, { data: [] }]);
    await expect(late).rejects.toMatchObject({ message: "session-unavailable" });
    expect((await catalog.refresh(catalog.source(input))).models).toMatchObject([
      { id: "model-a" },
    ]);
    expect(server.requestMany).toHaveBeenCalledTimes(4);
  } finally {
    old.resolve(healthy);
  }
});
