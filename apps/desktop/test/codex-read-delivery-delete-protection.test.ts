// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { RuntimeRequestError } from "../electron/main/runtime-host";
import { RUNTIME_METHODS } from "@agentkib/runtime-protocol";
import { CodexRuntimePreflight } from "../../../packages/backend/src/agents/codex/codex-runtime-preflight";
import {
  deleteManagedSessionRecord,
  saveManagedRecord,
} from "../../../packages/backend/src/managed-ledger";
import { managedLedgerPath } from "../../../packages/backend/src/sessions/read-delivery-database";
import {
  defaultLeadScope,
  LeadRegistry,
} from "../../../packages/backend/src/orchestration-registry";
import { rpcFailure } from "../../../packages/backend/src/rpc";
import {
  consumeReadDelivery,
  type ReadDeliveryTicket,
} from "@agentkib/backend/read-delivery-coordination";
import {
  handoffReadDelivery,
  READ_DELIVERY_PREPARE,
  READ_DELIVERY_READ,
  type ReadDeliveryReply,
} from "@agentkib/backend/read-delivery-ipc";
import { openReadDeliveryService } from "@agentkib/backend/read-delivery-service";
import { ReadDeliveryStorage } from "../../../packages/backend/src/sessions/read-delivery-storage";
import { cleanups, fixture, nativeId } from "./fixtures/codex-auto-continue";
import { startBackend } from "./session-baseline/harness";

const available = { available: true };
const requestTime = "2026-12-04T12:00:00.000Z";

async function runtime() {
  const f = fixture(true);
  f.setServerUserAgent("agentkib/0.167.0");
  await f.web.closeAsync();
  writeFileSync(
    join(f.root, "preferences.json"),
    JSON.stringify({ session_index_enabled: false, session_content_search_enabled: false }),
  );
  const sessionId = "fixture-managed-delete-target";
  const record = {
    id: sessionId,
    workspace_id: f.summary.workspace_id,
    workspace: f.workspace,
    cwd: f.workspace,
    home: f.home,
    native_id: nativeId,
    title: "Fixture target",
    created_at: requestTime,
    adopted: false,
    released: false,
    archived: false,
  };
  const write = (next = record) => saveManagedRecord(f.root, next);
  write();
  const backend = await startBackend({
    reuseData: true,
    data: f.root,
    workspace: f.workspace,
    environment: { HOME: f.root, CODEX_HOME: f.home, PATH: f.bin },
  });
  cleanups.push(backend.close);
  const authority = openReadDeliveryService(f.root);
  cleanups.push(() => authority.close());
  const client = {};
  const read = async (route: "with-target" | "generic" = "with-target") => {
    const result = await authority.request(
      client,
      READ_DELIVERY_READ,
      {
        deliveryRequestId: randomUUID(),
        deleteProtection: "same-ticket-v1",
        host: {
          ...(route === "with-target" && { target: "codex" }),
          request: { operation: "capabilities", sessionId, experimentalEnabled: true },
        },
      },
      () => true,
      async (params) => {
        try {
          return { result: await backend.rpc(RUNTIME_METHODS.sessionRequest, params) };
        } catch (error) {
          if (error instanceof RuntimeRequestError)
            return { error: { code: error.code, message: error.message, data: error.data } };
          return rpcFailure(null, error);
        }
      },
    );
    return { ...result, result: result.result as ReadDeliveryReply<unknown> | undefined };
  };
  const binding = "a".repeat(43);
  const prepare = (read: ReadDeliveryReply<unknown>) =>
    authority.request(
      client,
      READ_DELIVERY_PREPARE,
      {
        candidate: read.candidate!.id,
        target: read.target,
        deleteProof: read.candidate!.deleteProof,
        binding,
      },
      () => true,
      async () => {
        throw new Error("No extra role or catalog RPC");
      },
    );
  const registry = new LeadRegistry(f.root, "fixture-boot");
  const lead = (id: string) =>
    registry.create({
      sessionId: id,
      deviceId: "desktop-local",
      createdAt: requestTime,
      scope: defaultLeadScope([f.summary.workspace_id]),
      paused: true,
      reason: "user-paused",
    });
  return { ...f, record, sessionId, write, read, prepare, lead, registry, binding };
}

function candidate(reply: Awaited<ReturnType<Awaited<ReturnType<typeof runtime>>["read"]>>) {
  expect(reply.error).toBeUndefined();
  expect(reply.result?.result).toMatchObject({ features: { delete: available } });
  expect(reply.result?.candidate?.deleteProof).toBeDefined();
  return reply.result!;
}

it.each(["with-target", "generic"] as const)(
  "proves target independence and persisted hidden roles through the %s host route",
  async (route) => {
    const f = await runtime();
    const independent = candidate(await f.read(route));
    expect(independent.candidate?.deleteProof?.decision).toBe("independent");
    expect((await f.prepare(independent)).error).toBeUndefined();
    f.lead("fixture-lead");
    const db = new DatabaseSync(managedLedgerPath(f.root));
    try {
      db.prepare(
        "UPDATE orchestration_leads SET record=json_insert(record, '$.lanes[#]', json(?))",
      ).run(JSON.stringify({ sessionId: f.summary.id, agent: "future-provider" }));
    } finally {
      db.close();
    }
    const protectedReply = candidate(await f.read(route));
    expect(protectedReply.candidate?.deleteProof?.decision).toBe("protected");
    expect(JSON.stringify(protectedReply.candidate?.deleteProof)).not.toContain(f.summary.id);
  },
);

it("keeps an unresolved alias collision local and fails closed for an unreadable role identity", async () => {
  const f = await runtime();
  const byAlias = {
    ...f.record,
    id: "fixture-other-managed-owner",
    native_id: nativeId.toUpperCase(),
  };
  f.write(byAlias);
  expect(candidate(await f.read()).candidate?.deleteProof?.decision).toBe("unverified");
  f.lead(byAlias.id);
  expect(candidate(await f.read()).candidate?.deleteProof?.decision).toBe("protected");
  deleteManagedSessionRecord(f.root, byAlias.id);
  expect(candidate(await f.read()).candidate?.deleteProof?.decision).toBe("independent");

  const db = new DatabaseSync(managedLedgerPath(f.root));
  try {
    db.prepare(
      "UPDATE orchestration_leads SET record=json_insert(record, '$.lanes[#]', json(?))",
    ).run(JSON.stringify({ sessionId: 42, agent: "future-provider" }));
  } finally {
    db.close();
  }
  expect(candidate(await f.read()).candidate?.deleteProof?.decision).toBe("unverified");
});

it("retains unchanged title evidence, revokes on assignment before handoff, and never resurrects it", async () => {
  const f = await runtime();
  const independent = candidate(await f.read());
  f.write({ ...f.record, title: "Renamed fixture target" });
  const native = f.readers.managedCodexCandidates([nativeId], () => true).sessions[0].session;
  f.store.sessions.sync(
    f.summary.workspace_id,
    "codex",
    [{ ...native, title: "Renamed index row" }],
    false,
  );
  const prepared = await f.prepare(independent);
  expect(prepared.error).toBeUndefined();
  f.lead(f.summary.id);
  f.registry.remove(f.summary.id);
  const handoff = vi.fn();
  expect(() =>
    consumeReadDelivery(
      f.root,
      independent.candidate!.instance,
      prepared.result as Parameters<typeof consumeReadDelivery>[2],
      f.binding,
      handoff,
    ),
  ).toThrow();
  expect(handoff).not.toHaveBeenCalled();
  expect(candidate(await f.read()).candidate?.deleteProof?.decision).toBe("independent");
});

it.each(["managed", "indexed"] as const)(
  "rejects %s reverse-claim ABA before the original lookup can bind",
  async (kind) => {
    const f = await runtime();
    // The existing CLI preflight is an explicit barrier inside the first capability read.
    const preflight = f.version.getMockImplementation()!;
    const change = {
      managed: () => {
        const rival = {
          ...f.record,
          id: "different-managed-id",
          native_id: nativeId.toUpperCase(),
        };
        f.write(rival);
        deleteManagedSessionRecord(f.root, rival.id);
      },
      indexed: () => {
        const mixed = nativeId.replace("aaaaaaaa", "aAaAaAaA");
        f.store.sessions.sync(
          f.summary.workspace_id,
          "codex",
          [
            {
              native_ref: mixed,
              agent: "codex",
              title: "Reverse claimant",
              created_at: requestTime,
              updated_at: null,
              message_count: 1,
              git_branch: null,
              archived: false,
              sidechain: false,
              availability: "readable",
              origin: "interactive",
            },
          ],
          false,
        );
        f.store.sessions.forget([f.store.sessions.id("codex", mixed)]);
      },
    }[kind];
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    f.version.mockImplementationOnce(async function (this: CodexRuntimePreflight) {
      entered.resolve();
      await finish.promise;
      return preflight.call(this);
    });
    const reading = f.read();
    await Promise.race([
      entered.promise,
      reading.then((reply) => {
        throw new Error(JSON.stringify(reply));
      }),
    ]);
    change();
    finish.resolve();
    const reply = await reading;
    expect(reply.error).toMatchObject({
      data: expect.objectContaining({ detail: "session-unavailable" }),
    });
    expect(candidate(await f.read()).candidate?.deleteProof?.decision).toBe("independent");
  },
);

it("retires native selector and rollout header proof before PREPARE", async () => {
  const f = await runtime();
  const independent = candidate(await f.read());
  expect(independent.candidate!.source.aliasHistory).toBeDefined();
  writeFileSync(
    f.compressedTranscript,
    zstdCompressSync(f.history.replace('"type":"session_meta"', '"type":"not-a-session"')),
  );
  expect((await f.prepare(independent)).error).toBeDefined();
  writeFileSync(f.compressedTranscript, zstdCompressSync(f.history));

  const recovered = candidate(await f.read());
  const native = new DatabaseSync(join(f.home, "state_5.sqlite"));
  try {
    native.prepare("UPDATE threads SET cwd=?").run(join(f.workspace, "different-root"));
  } finally {
    native.close();
  }
  expect((await f.prepare(recovered)).error).toBeDefined();
});

it("retires a native alias directory comparison without a selector or transcript edit", async () => {
  const f = await runtime();
  const entry = join(f.root, "fixture-alias-cwd");
  const other = join(f.root, "fixture-other-cwd");
  const linkKind = process.platform === "win32" ? "junction" : "dir";
  mkdirSync(other);
  symlinkSync(f.workspace, entry, linkKind);
  const native = new DatabaseSync(join(f.home, "state_5.sqlite"));
  try {
    expect(native.prepare("UPDATE threads SET cwd=?").run(entry).changes).toBe(1);
  } finally {
    native.close();
  }
  const reply = candidate(await f.read());
  expect(reply.candidate?.deleteProof?.decision).toBe("independent");
  expect(reply.candidate?.source?.aliasHistory?.directoryRelations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        relation: "native-alias-cwd-agreement",
        right: expect.objectContaining({ entry }),
        matches: true,
      }),
    ]),
  );
  const ticket = await f.prepare(reply);
  expect(ticket.error).toBeUndefined();
  rmSync(entry);
  symlinkSync(other, entry, linkKind);
  const handoff = vi.fn();
  expect(() =>
    handoffReadDelivery(
      f.root,
      reply.candidate!,
      ticket.result as ReadDeliveryTicket,
      f.binding,
      () => {},
      handoff,
    ),
  ).toThrow();
  expect(handoff).not.toHaveBeenCalled();
});

it("rechecks a second native alias after spending the ticket and before handing off", async () => {
  const f = await runtime();
  const alternate = join(f.home, "sessions", "fixture-alternate-rollout.jsonl");
  writeFileSync(alternate, f.history);
  const native = new DatabaseSync(join(f.home, "state_5.sqlite"));
  try {
    native
      .prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)")
      .run(nativeId.toUpperCase(), alternate, f.workspace, "Fixture alternate", "cli", 0);
  } finally {
    native.close();
  }

  const deliver = async (change?: () => void) => {
    const reply = candidate(await f.read());
    expect(reply.candidate?.deleteProof?.decision).toBe("independent");
    expect(reply.candidate?.source?.aliasHistory?.alternateFiles).toContainEqual([
      alternate,
      expect.any(String),
    ]);
    const prepared = await f.prepare(reply);
    expect(prepared.error).toBeUndefined();
    const handoff = vi.fn();
    const send = () =>
      handoffReadDelivery(
        f.root,
        reply.candidate!,
        prepared.result as ReadDeliveryTicket,
        f.binding,
        () => {},
        handoff,
      );
    if (!change) {
      send();
      expect(handoff).toHaveBeenCalledOnce();
      return;
    }
    const writeTable = ReadDeliveryStorage.prototype.writeTable;
    const spend = vi.spyOn(ReadDeliveryStorage.prototype, "writeTable");
    let changed = false;
    spend.mockImplementation(function (this: ReadDeliveryStorage, table, initialize) {
      writeTable.call(this, table, initialize);
      if (!changed && !initialize && table.slots.every((slot) => slot === null)) {
        changed = true;
        change();
      }
    });
    try {
      expect(send).toThrow();
      expect(changed).toBe(true);
      expect(handoff).not.toHaveBeenCalled();
    } finally {
      spend.mockRestore();
    }
  };
  await deliver();
  await deliver(() => writeFileSync(alternate, f.history.replace(nativeId, randomUUID())));
  expect(candidate(await f.read()).candidate?.deleteProof?.decision).toBe("unverified");
});
