// @vitest-environment node
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { codexCatalogKey } from "../../../packages/backend/src/agents/codex/codex-catalog-cache";
import { pendingCodexFollowerCapabilityFacts } from "../../../packages/backend/src/agents/codex/codex-follower-read-evidence";
import { ReadDeliveryError } from "../../../packages/backend/src/sessions/read-delivery-coordination";
import * as deliveryFiles from "../../../packages/backend/src/sessions/read-delivery-executable";
import * as deliveryWrite from "../../../packages/backend/src/sessions/read-delivery-write";
import { fixture } from "./fixtures/codex-auto-continue";
import { withDestination } from "./fixtures/codex-read-delivery-destination";

const available = { available: true };
const retiring = { available: false, reason: "session-retiring" };
const unavailable = { available: false, reason: "session-unavailable" };
const retired = { status: 409, body: { error: "session-unavailable" } };
const busy = { available: false, reason: "session-busy" };
const liveCapabilities = (send = available, settings = available) => ({
  executionMode: "codex-managed",
  features: { send, settings, "settings-state": available, "queue-list": available },
});
const runningCapabilities = (settings = available) => ({
  ...liveCapabilities(busy, settings),
  features: { ...liveCapabilities(busy, settings).features, stop: available },
});

async function resident(initial: "absent" | "file" | "directory", running = false) {
  const f = fixture();
  f.setServerUserAgent("agentkib/0.167.0");
  const auth = join(f.home, "auth.json");
  if (initial === "file") writeFileSync(auth, "fixture first account");
  if (initial === "directory") mkdirSync(auth);
  expect(await f.send()).toMatchObject({ accepted: true });
  const original = f.servers.at(-1)!;
  f.intercept((method, _params, server) =>
    method === "thread/queue/list" && server === original
      ? { data: [{ id: "fixture-existing-queue-item" }], nextCursor: null }
      : undefined,
  );
  if (!running) {
    original.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });
  }
  const current = (experimentalEnabled = true) =>
    f.web.managedQuery({ operation: "capabilities", sessionId: f.summary.id, experimentalEnabled });
  return {
    ...f,
    auth,
    original,
    current,
    target: "/managed/capabilities?sessionId=" + f.summary.id,
  };
}

it.each(["file", "directory"] as const)(
  "narrows resident send and settings on initial read of %s while keeping independent operations",
  async (initial) => {
    const f = await resident(initial);
    if (initial === "file") writeFileSync(f.auth, "fixture replacement account");
    const denial = initial === "file" ? retiring : unavailable;
    const before = [...f.methods];
    expect(await f.current()).toMatchObject(liveCapabilities(denial, denial));
    expect(await f.current(false)).toMatchObject({
      features: {
        send: { available: false, reason: "control-disabled" },
        settings: { available: false, reason: "control-disabled" },
        "settings-state": available,
      },
    });
    expect(f.methods).toEqual(before);
    expect(f.original.connected).toBe(true);
    if (initial === "directory") return;

    f.intercept(() => undefined);
    expect(
      await f.web.managedSettingsState({ operation: "settings-state", sessionId: f.summary.id }),
    ).toMatchObject(available);
    expect(f.original.closed).toBe(true);
    const frames = () =>
      f.methods.filter((method) => method === "thread/resume" || method === "turn/start");
    const written = frames();
    expect(await f.send()).toMatchObject({
      accepted: false,
      controlOutcome: "not-dispatched",
      reason: "model-unverified",
    });
    expect(frames()).toEqual(written);
    expect(await f.send({ operation: "settings", model: "model-a" })).toMatchObject({
      accepted: true,
    });
    expect(await f.send()).toMatchObject({ accepted: true });
    expect(frames().slice(written.length)).toEqual(["thread/resume", "turn/start"]);
    expect(f.servers.at(-1)).not.toBe(f.original);
    f.servers.at(-1)!.complete();
    expect(await f.live()).toMatchObject({ status: "idle" });
    expect(await f.current()).toMatchObject(liveCapabilities());
  },
);

it("treats errors of both resident credential samples as unavailable instead of stable", async () => {
  const f = await resident("absent");
  const file = deliveryFiles.observeReadDeliveryFile;
  const observe = vi.spyOn(deliveryFiles, "observeReadDeliveryFile");
  observe.mockImplementation((entry) => {
    if (entry.endsWith("auth.json"))
      throw Object.assign(new Error("fixture error"), { code: "EIO" });
    return file(entry);
  });
  try {
    expect(await f.current()).toMatchObject(liveCapabilities(unavailable, unavailable));
  } finally {
    observe.mockRestore();
  }
});

it("keeps an original running turn stoppable after an observed credential replacement", async () => {
  const f = await resident("file", true);
  expect(await f.current()).toMatchObject({
    features: {
      send: { available: false, reason: "session-busy" },
      settings: available,
      stop: available,
    },
  });
  writeFileSync(f.auth, "fixture replacement account");
  const before = [...f.methods];
  expect(await f.current()).toMatchObject({
    features: {
      send: { available: false, reason: "session-busy" },
      settings: retiring,
      stop: available,
      "queue-add": available,
    },
  });
  expect(f.methods).toEqual(before);
});

it("refuses delivery while a credential change awaits the guard without blocking internal reads", async () => {
  const f = await resident("file", true);
  const write = deliveryWrite.writeReadDeliveryFacts;
  const guardBusy = vi.spyOn(deliveryWrite, "writeReadDeliveryFacts");
  await withDestination(
    f,
    "paired HTTP",
    () => undefined,
    async (read) => {
      expect(await read(f.target)).toMatchObject({ status: 200, body: runningCapabilities() });
      guardBusy.mockImplementation((dataDir, commit) => {
        if (dataDir === f.root) throw new ReadDeliveryError("busy");
        return write(dataDir, commit);
      });
      writeFileSync(f.auth, "fixture replacement");
      try {
        expect(await f.current()).toMatchObject(runningCapabilities(retiring));
        expect(await read(f.target)).toEqual(retired);
        expect(pendingCodexFollowerCapabilityFacts(f.root, f.summary.id)).toBeDefined();
      } finally {
        guardBusy.mockRestore();
        await pendingCodexFollowerCapabilityFacts(f.root, f.summary.id);
      }
      expect(await read(f.target)).toMatchObject({
        status: 200,
        body: runningCapabilities(retiring),
      });
    },
  );
});

describe.each(["paired HTTP", "paired WebSocket", "desktop direct"] as const)(
  "resident credentials via %s",
  (transport) => {
    it.each(["read", "prepare", "handoff"] as const)(
      "binds legitimate absence to the original file sample through %s",
      async (stage) => {
        const f = await resident("absent", true);
        let change: (() => void) | undefined;
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage || !change) return;
            const apply = change;
            change = undefined;
            apply();
          },
          async (read) => {
            const response = { status: 200, body: runningCapabilities() };
            expect(await read(f.target)).toMatchObject(response);
            change = () => writeFileSync(join(f.home, "unrelated"), "fixture unrelated");
            expect(await read(f.target)).toMatchObject(response);
            const before = [...f.methods];
            change = () => writeFileSync(f.auth, "fixture replacement");
            const result = await read(f.target);
            expect(result).toEqual(retired);
            expect(JSON.stringify(result)).not.toContain(f.root);
            expect(change).toBeUndefined();
            expect(await read(f.target)).toMatchObject({
              status: 200,
              body: runningCapabilities(retiring),
            });
            expect(f.methods).toEqual(before);
          },
        );
      },
    );

    it.each(["read", "prepare"] as const)(
      "retires an observed credentials round trip through %s",
      async (stage) => {
        const f = await resident("absent", true);
        let armed = false;
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage || !armed) return;
            armed = false;
            return (async () => {
              writeFileSync(f.auth, "fixture replacement");
              expect(await f.current()).toMatchObject(runningCapabilities(retiring));
              rmSync(f.auth);
              expect(await f.current()).toMatchObject(runningCapabilities());
            })();
          },
          async (read) => {
            const response = { status: 200, body: runningCapabilities() };
            expect(await read(f.target)).toMatchObject(response);
            armed = true;
            expect(await read(f.target)).toEqual(retired);
            expect(armed).toBe(false);
            expect(await read(f.target)).toMatchObject(response);
          },
        );
      },
    );

    it("retires identity notifications without treating routing-only readiness as identity", async () => {
      const f = await resident("file", true);
      let reason: string | undefined;
      await withDestination(
        f,
        transport,
        (stage) => {
          if (stage !== "prepare" || !reason) return;
          f.original.emit("notification", { method: "account/updated", params: { reason } });
          reason = undefined;
        },
        async (read) => {
          const response = { status: 200, body: runningCapabilities() };
          expect(await read(f.target)).toMatchObject(response);
          reason = "workspaceRoutingReady";
          expect(await read(f.target)).toMatchObject(response);
          expect(reason).toBeUndefined();
          reason = "fixtureIdentityChanged";
          expect(await read(f.target)).toEqual(retired);
          expect(reason).toBeUndefined();
          expect(await read(f.target)).toMatchObject(response);
        },
      );
    });

    it("retires a credential round trip observed by same-HOME catalog sampling only", async () => {
      const f = await resident("absent", true);
      const other = join(f.root, "other-home");
      mkdirSync(other);
      const executable = join(f.bin, process.platform === "win32" ? "codex.exe" : "codex");
      let sampleHome: string | undefined;
      await withDestination(
        f,
        transport,
        (stage) => {
          if (stage !== "prepare" || !sampleHome) return;
          const home = sampleHome;
          sampleHome = undefined;
          const auth = join(home, "auth.json");
          const before = codexCatalogKey(executable, home, f.workspace);
          writeFileSync(auth, "fixture replacement");
          expect(codexCatalogKey(executable, home, f.workspace)).not.toBe(before);
          rmSync(auth);
          expect(codexCatalogKey(executable, home, f.workspace)).toBe(before);
        },
        async (read) => {
          const response = { status: 200, body: runningCapabilities() };
          expect(await read(f.target)).toMatchObject(response);
          sampleHome = other;
          expect(await read(f.target)).toMatchObject(response);
          expect(sampleHome).toBeUndefined();
          sampleHome = f.home;
          expect(await read(f.target)).toEqual(retired);
          expect(sampleHome).toBeUndefined();
          expect(await read(f.target)).toMatchObject(response);
        },
      );
    });
  },
);
