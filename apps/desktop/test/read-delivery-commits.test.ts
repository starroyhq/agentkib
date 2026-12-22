// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { readManagedRecord, saveManagedRecord } from "../../../packages/backend/src/managed-ledger";
import type { NativeSession } from "../../../packages/backend/src/session-store";
import {
  consumeReadDelivery,
  openReadDeliveryAuthority,
} from "../../../packages/backend/src/sessions/read-delivery-coordination";
import {
  commitReadDeliveryFacts,
  installReadDeliveryWriteAuthority,
} from "../../../packages/backend/src/sessions/read-delivery-write";
import { openQueueReadWorld } from "../../../packages/backend/src/sessions/queue-read-world";
import { BackendStore } from "../../../packages/backend/src/store";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanups.splice(0).reverse()) dispose();
});

function fixture() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "read-delivery-commits-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace");
  mkdirSync(workspace);
  const store = new BackendStore(path.join(root, "agentkib.db"));
  store.sql.run(
    "INSERT INTO workspaces(id,canonical_path,name,status,last_discovered_at) VALUES(?,?,?,?,?)",
    "workspace",
    workspace,
    "Fixture",
    "healthy",
    "2026-12-22T00:00:00Z",
  );
  cleanups.push(() => store.close());
  const authority = openReadDeliveryAuthority(root);
  cleanups.push(() => authority.close(), installReadDeliveryWriteAuthority(root, authority));
  const world = openQueueReadWorld(root);
  cleanups.push(() => world.close());
  const session = (nativeRef: string, archived: boolean): NativeSession => ({
    native_ref: nativeRef,
    agent: "codex",
    title: nativeRef,
    created_at: null,
    updated_at: null,
    message_count: 2,
    git_branch: null,
    archived,
    sidechain: false,
    availability: "readable",
    origin: "interactive",
  });
  const sync = (archived: boolean, neighborArchived = false) =>
    store.sessions.sync("workspace", "codex", [
      session("observed", archived),
      session("neighbor", neighborArchived),
    ]);
  const sessionId = store.sessions.id("codex", "observed");
  return { root, store, authority, world, sessionId, sync };
}

it.each(["archive", "forget"] as const)("gates a real index %s before it commits", (change) => {
  const { root, store, authority, world, sessionId, sync } = fixture();
  sync(false);
  const issue = () => {
    const witness = world.read(sessionId);
    witness.observe("index", () => JSON.stringify(store.sessions.queueReadFacts(sessionId)));
    return authority.register(
      "queue",
      () => witness.current(),
      () => witness.close(),
    );
  };
  const mutate = () => {
    if (change === "archive") sync(true);
    else store.sessions.forget([sessionId]);
  };
  const winner = issue();
  consumeReadDelivery(root, authority.instance, winner, "queue", () => {
    expect(mutate).toThrow();
    expect(store.sessions.get(sessionId)).toMatchObject({ archived: false });
  });

  const stale = issue();
  mutate();
  sync(false);
  const receive = vi.fn();
  expect(() => consumeReadDelivery(root, authority.instance, stale, "queue", receive)).toThrow();
  const fresh = issue();
  // Background scans and unrelated index updates retain positive delivery evidence.
  sync(false);
  sync(false, true);
  consumeReadDelivery(root, authority.instance, fresh, "queue", receive);
  expect(receive).toHaveBeenCalledOnce();
});

it("gates durable ledger updates until delivery and invalidates unregistered evidence on ABA", () => {
  const { root, authority, world, sessionId } = fixture();
  const state = () => readManagedRecord(root, sessionId)?.released === true;
  const write = (released: boolean) => saveManagedRecord(root, { id: sessionId, released });
  write(false);
  const witness = world.read(sessionId);
  witness.observe("ledger", state);
  const current = authority.register("queue", () => witness.current());
  consumeReadDelivery(root, authority.instance, current, "queue", () => {
    expect(() => write(true)).toThrow();
    expect(state()).toBe(false);
  });
  expect(witness.current()).toBe(true);
  write(true);
  write(false);
  expect(witness.current()).toBe(false);
  expect(() => authority.register("queue", () => witness.current())).toThrow();
});

it("retains a ticket on confirmed SQLite rollback and abandons it on post-commit publication loss", () => {
  const { root, authority } = fixture();
  const database = new DatabaseSync(":memory:");
  cleanups.push(() => database.close());
  database.exec(`
    CREATE TABLE parent (id INTEGER PRIMARY KEY);
    CREATE TABLE child (id INTEGER REFERENCES parent DEFERRABLE INITIALLY DEFERRED);
  `);
  const rollback = authority.register("queue", authority.observe());
  database.exec("BEGIN; INSERT INTO child VALUES (1)");
  expect(() => commitReadDeliveryFacts(database, root)).toThrow(/FOREIGN KEY/);
  expect(database.isTransaction).toBe(false);
  const receive = vi.fn();
  consumeReadDelivery(root, authority.instance, rollback, "queue", receive);

  const uncertain = authority.register("queue", authority.observe());
  database.exec("BEGIN; INSERT INTO parent VALUES (1)");
  expect(() =>
    commitReadDeliveryFacts(database, root, () => {
      throw new Error("injected publication loss");
    }),
  ).not.toThrow();
  expect(database.prepare("SELECT id FROM parent").get()).toMatchObject({ id: 1 });
  expect(() =>
    consumeReadDelivery(root, authority.instance, uncertain, "queue", receive),
  ).toThrow();
  expect(receive).toHaveBeenCalledOnce();
});
