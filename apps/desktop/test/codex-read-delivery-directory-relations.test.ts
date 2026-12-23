// @vitest-environment node
import { mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { saveManagedRecord } from "../../../packages/backend/src/managed-ledger";
import { fixture, nativeId } from "./fixtures/codex-auto-continue";
import { settingsFixture } from "./fixtures/codex-follower-settings";
import { withDestination, type Stage } from "./fixtures/codex-read-delivery-destination";

type Feature = "send" | "settings";
type Route = "managed" | "codex";
const denied = { status: 409, body: { error: "session-unavailable" } };
const feature = (name: Feature, available: boolean, reason?: string) => ({
  status: 200,
  body: { features: { [name]: { available, ...(reason && { reason }) } } },
});

function redirect(entry: string, directory: string) {
  rmSync(entry, { force: true });
  symlinkSync(directory, entry, process.platform === "win32" ? "junction" : "dir");
  expect(realpathSync(entry)).toBe(realpathSync(directory));
}

function historyFixture() {
  const f = fixture(true);
  saveManagedRecord(f.root, {
    id: f.summary.id,
    workspace_id: f.summary.workspace_id,
    workspace: f.workspace,
    cwd: f.workspace,
    home: f.home,
    native_id: nativeId,
    title: f.summary.title,
    created_at: "2026-12-23T00:00:00.000Z",
    adopted: true,
    released: false,
    archived: false,
  });
  return f;
}

function setIndexDirectory(home: string, entry: string) {
  const db = new DatabaseSync(join(home, "state_5.sqlite"));
  try {
    expect(db.prepare("UPDATE threads SET cwd=? WHERE id=?").run(entry, nativeId).changes).toBe(1);
  } finally {
    db.close();
  }
}

const routes: Route[] = ["managed", "codex"];
const stages: Stage[] = ["read", "prepare", "handoff"];
const combinations = routes.flatMap((route) => stages.map((stage) => ({ stage, route })));
const target = (route: Route, sessionId: string) => `/${route}/capabilities?sessionId=${sessionId}`;

describe.each(["paired HTTP", "paired WebSocket", "desktop direct"] as const)(
  "protected directory relations via %s",
  (transport) => {
    it.each(combinations)(
      "binds indexed history cwd at $stage on $route",
      async ({ stage, route }) => {
        const f = historyFixture();
        const indexed = join(f.root, "fixture-index-directory");
        const outside = join(f.root, "fixture-outside-directory");
        mkdirSync(outside);
        redirect(indexed, f.workspace);
        setIndexDirectory(f.home, indexed);
        let change: (() => void) | undefined;
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage) return;
            const update = change;
            change = undefined;
            update?.();
          },
          async (read) => {
            const capabilities = () => read(target(route, f.summary.id));
            expect(await capabilities()).toMatchObject(feature("send", true));
            change = () => writeFileSync(join(outside, "unrelated"), "fixture");
            expect(await capabilities()).toMatchObject(feature("send", true));
            expect(change).toBeUndefined();
            change = () => redirect(indexed, outside);
            expect(await capabilities()).toEqual(denied);
            expect(change).toBeUndefined();
            expect(await capabilities()).toMatchObject(
              feature("send", false, "native-policy-unconfirmed"),
            );
            change = () => redirect(indexed, f.workspace);
            expect(await capabilities()).toEqual(denied);
            expect(change).toBeUndefined();
            expect(await capabilities()).toMatchObject(feature("send", true));
            expect(f.methods).not.toContain("turn/start");
          },
        );
      },
    );

    it.each(combinations)(
      "binds follower snapshot cwd at $stage on $route",
      async ({ stage, route }) => {
        const f = settingsFixture((sample) => {
          const entry = join(sample.root, "fixture-snapshot-directory");
          redirect(entry, sample.workspace);
          return entry;
        });
        const snapshot = join(f.root, "fixture-snapshot-directory");
        const outside = join(f.root, "fixture-outside-directory");
        mkdirSync(outside);
        let change: (() => void) | undefined;
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage) return;
            const update = change;
            change = undefined;
            update?.();
          },
          async (read) => {
            const capabilities = () => read(target(route, f.summary.id));
            expect(await capabilities()).toMatchObject(feature("settings", true));
            change = () => writeFileSync(join(outside, "unrelated"), "fixture");
            expect(await capabilities()).toMatchObject(feature("settings", true));
            expect(change).toBeUndefined();
            change = () => redirect(snapshot, outside);
            expect(await capabilities()).toEqual(denied);
            expect(change).toBeUndefined();
            expect(await capabilities()).toMatchObject(
              feature("settings", false, "follower-operation-unverified"),
            );
            change = () => redirect(snapshot, f.workspace);
            expect(await capabilities()).toEqual(denied);
            expect(change).toBeUndefined();
            expect(await capabilities()).toMatchObject(feature("settings", true));
            expect(f.methods).not.toContain("turn/start");
          },
        );
      },
    );

    it.each(combinations)(
      "binds the project config independently at $stage on $route",
      async ({ stage, route }) => {
        const f = settingsFixture();
        const directory = join(f.workspace, ".codex");
        mkdirSync(directory);
        let change: (() => void) | undefined;
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage) return;
            const update = change;
            change = undefined;
            update?.();
          },
          async (read) => {
            const capabilities = () => read(target(route, f.summary.id));
            expect(await capabilities()).toMatchObject(feature("settings", true));
            change = () => writeFileSync(join(directory, "other.toml"), "# fixture unrelated");
            expect(await capabilities()).toMatchObject(feature("settings", true));
            expect(change).toBeUndefined();
            change = () =>
              writeFileSync(join(directory, "config.toml"), "# fixture project config");
            expect(await capabilities()).toEqual(denied);
            expect(change).toBeUndefined();
            expect(await capabilities()).toMatchObject(feature("settings", true));
            change = () => rmSync(join(directory, "config.toml"));
            expect(await capabilities()).toEqual(denied);
            expect(change).toBeUndefined();
            expect(await capabilities()).toMatchObject(feature("settings", true));
          },
        );
      },
    );

    it.each(combinations.filter(({ stage }) => stage !== "handoff"))(
      "retires an observed follower directory round trip at $stage on $route",
      async ({ stage, route }) => {
        const f = settingsFixture((sample) => {
          const entry = join(sample.root, "fixture-observed-directory");
          redirect(entry, sample.workspace);
          return entry;
        });
        const snapshot = join(f.root, "fixture-observed-directory");
        const saved = join(f.root, "fixture-retained-link");
        const outside = join(f.root, "fixture-other-directory");
        mkdirSync(outside);
        let observe = false;
        await withDestination(
          f,
          transport,
          (when) => {
            if (when !== stage || !observe) return;
            observe = false;
            return (async () => {
              renameSync(snapshot, saved);
              redirect(snapshot, outside);
              expect(await f.current()).toMatchObject(feature("settings", false).body);
              rmSync(snapshot);
              renameSync(saved, snapshot);
              expect(await f.current()).toMatchObject(feature("settings", true).body);
            })();
          },
          async (read) => {
            const capabilities = () => read(target(route, f.summary.id));
            expect(await capabilities()).toMatchObject(feature("settings", true));
            observe = true;
            expect(await capabilities()).toEqual(denied);
            expect(observe).toBe(false);
            expect(await capabilities()).toMatchObject(feature("settings", true));
          },
        );
      },
    );
  },
);

it("keeps a missing follower directory negative and retires it when the alias appears", async () => {
  const f = settingsFixture((sample) => join(sample.root, "fixture-missing-follower-directory"));
  let create = false;
  await withDestination(
    f,
    "paired HTTP",
    (when) => {
      if (when === "handoff" && create) {
        create = false;
        redirect(join(f.root, "fixture-missing-follower-directory"), f.workspace);
      }
    },
    async (read) => {
      const capabilities = () => read(target("managed", f.summary.id));
      expect(await capabilities()).toMatchObject(
        feature("settings", false, "follower-operation-unverified"),
      );
      create = true;
      expect(await capabilities()).toEqual(denied);
      expect(create).toBe(false);
      expect(await capabilities()).toMatchObject(feature("settings", true));
    },
  );
});

it("keeps a verified older parent index and retires its independently redirected creation cwd", async () => {
  const f = historyFixture();
  const created = join(f.workspace, "fixture-created-directory");
  const outside = join(f.root, "fixture-outside-creation");
  const alias = join(f.root, "fixture-creation-alias");
  mkdirSync(created);
  mkdirSync(outside);
  redirect(alias, created);
  const header = f.history.indexOf("\n");
  const row = JSON.parse(f.history.slice(0, header));
  row.payload.cwd = alias;
  writeFileSync(
    f.compressedTranscript,
    zstdCompressSync(JSON.stringify(row) + f.history.slice(header)),
  );
  let change = false;
  await withDestination(
    f,
    "paired HTTP",
    (stage) => {
      if (stage === "handoff" && change) {
        change = false;
        redirect(alias, outside);
      }
    },
    async (read) => {
      const capabilities = () => read(target("managed", f.summary.id));
      expect(await capabilities()).toMatchObject(feature("send", true));
      change = true;
      expect(await capabilities()).toEqual(denied);
      expect(change).toBe(false);
      expect(await capabilities()).toMatchObject(
        feature("send", false, "native-policy-unconfirmed"),
      );
    },
  );
});

it("retires an observed native directory round trip even when both valid parents allow sending", async () => {
  const f = historyFixture();
  const inner = join(f.workspace, "fixture-inner-parent");
  const created = join(inner, "fixture-original-creation");
  const indexed = join(f.root, "fixture-indexed-parent");
  const original = join(f.root, "fixture-original-link");
  mkdirSync(created, { recursive: true });
  redirect(indexed, f.workspace);
  setIndexDirectory(f.home, indexed);
  const header = f.history.indexOf("\n");
  const row = JSON.parse(f.history.slice(0, header));
  row.payload.cwd = created;
  writeFileSync(
    f.compressedTranscript,
    zstdCompressSync(JSON.stringify(row) + f.history.slice(header)),
  );
  let changed = false;
  await withDestination(
    f,
    "paired HTTP",
    (stage) => {
      if (stage !== "prepare" || !changed) return;
      changed = false;
      return (async () => {
        renameSync(indexed, original);
        redirect(indexed, inner);
        expect(await f.live()).toMatchObject({ sendEnabled: true });
        rmSync(indexed);
        renameSync(original, indexed);
        expect(await f.live()).toMatchObject({ sendEnabled: true });
      })();
    },
    async (read) => {
      const capabilities = () => read(target("managed", f.summary.id));
      expect(await capabilities()).toMatchObject(feature("send", true));
      changed = true;
      expect(await capabilities()).toEqual(denied);
      expect(changed).toBe(false);
      expect(await capabilities()).toMatchObject(feature("send", true));
    },
  );
});
