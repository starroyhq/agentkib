// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { SESSION_MESSAGE_LIMITS } from "@agentkib/runtime-protocol";
import { acquirePortableFileLease } from "@agentkib/backend/managed-session-lock";
import { readQueuedUploadCustody } from "@agentkib/backend/queued-upload-custody";
import { DatabaseSync } from "node:sqlite";
import { AttachmentStore } from "./attachments";
import { settleClaudeAttachments } from "./claude-attachment-receipts";

describe("private attachment input storage", () => {
  let dir: string;
  let store: AttachmentStore;
  const owner = { deviceId: "phone", sessionId: "task" };
  const bytes = async function* (value = "hello") {
    yield Buffer.from(value);
  };
  const binary = async function* (value: Buffer) {
    yield value;
  };
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aE1sAAAAASUVORK5CYII=",
    "base64",
  );
  async function terminalWorkspace(name = "work tree") {
    const cwd = join(dir, name);
    await mkdir(cwd);
    return realpath(cwd);
  }
  function terminalFiles(text: string) {
    return [...text.matchAll(/\((file:[^\s)]+)\)/g)].map((match) => fileURLToPath(match[1]));
  }
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ak-attachments-"));
    store = new AttachmentStore(dir);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  it.each([
    ...["queued", "dispatched"].flatMap((phase) =>
      ["missing", "empty", "empty-ids", "wrong-ids", "partial-ids"].map((damage) => [
        phase,
        damage,
      ]),
    ),
    ["queued", "intact"],
  ])("protects a %s upload when its request ledger is %s", async (phase, damage) => {
    const runtime = join(dir, "backend");
    const file = await store.upload(bytes(), owner, "pending.txt", "text/plain", () => {});
    const second = await store.upload(bytes(), owner, "second.txt", "text/plain", () => {});
    const decoy = await store.upload(bytes(), owner, "decoy.txt", "text/plain", () => {});
    const ids = [file.id, second.id];
    await store.inputForAgent("phone", "task", ids, "Pending", "acp", "pending-request");
    const disposable = await store.upload(
      bytes(),
      { deviceId: "other", sessionId: "independent" },
      "draft.txt",
      "text/plain",
      () => {},
    );
    const guarded = new AttachmentStore(dir, () => readQueuedUploadCustody(runtime));
    const cleanup = await guarded.captureSessionRemoval("task");
    const ledger = join(runtime, "codex-managed");
    await mkdir(ledger, { recursive: true });
    const database = new DatabaseSync(join(ledger, "executions.sqlite"));
    try {
      database.exec(`CREATE TABLE managed_commands(request_id TEXT PRIMARY KEY,
        session_id TEXT, device_id TEXT, phase TEXT, evidence TEXT, result TEXT)`);
      database.prepare("INSERT INTO managed_commands VALUES (?,?,?,?,?,?)").run(
        "pending-request",
        "task",
        "phone",
        "resolved",
        JSON.stringify({
          executionMode: "devin-print",
          operation: "queue-add",
          ...(phase === "dispatched" && { queuedSubmission: { status: "dispatched" } }),
        }),
        JSON.stringify({
          accepted: true,
          queuedSubmission: { id: "pending-item", clientUserMessageId: "pending-request" },
        }),
      );
      if (phase === "queued") {
        database.exec(
          "CREATE TABLE claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL)",
        );
        database.prepare("INSERT INTO claude_host_states VALUES (?,?)").run(
          "serial-session-queue:task:proof",
          JSON.stringify({
            work: [
              {
                id: "pending-item",
                status: "pending",
                originRequestId: "pending-request",
                deviceId: "phone",
                originDeviceId: "phone",
                input: [
                  { type: "text", text: "Pending" },
                  ...[file, second].map(({ id, name, mime, size, version }) => ({
                    type: "acpQueuedAttachmentV1",
                    id,
                    name,
                    mime,
                    size,
                    version,
                  })),
                ],
              },
            ],
          }),
        );
      }
    } finally {
      database.close();
    }
    const requestsPath = join(dir, "requests.json");
    if (damage === "intact") {
      await guarded.remove("phone", "task", decoy.id, decoy.version);
      await expect(guarded.remove("phone", "task", file.id, file.version)).rejects.toThrow(
        "attachment_in_use",
      );
      return;
    }
    const originalRequest = await readFile(requestsPath, "utf8");
    let damagedDocument: string | undefined;
    if (damage === "missing") await unlink(requestsPath);
    else {
      const document = JSON.parse(originalRequest);
      if (damage === "empty") document.requests = [];
      else
        document.requests[0].ids =
          damage === "partial-ids" ? [second.id] : damage === "wrong-ids" ? [decoy.id] : [];
      damagedDocument = JSON.stringify(document);
      await writeFile(requestsPath, damagedDocument);
    }
    await expect(guarded.remove("phone", "task", file.id, file.version)).rejects.toThrow(
      "attachment_in_use",
    );
    const age = vi.spyOn(Date, "now").mockReturnValue(file.createdAt + 3 * 86_400_000);
    try {
      if (phase === "dispatched" || damage === "missing" || damage === "empty") {
        // An incomplete proof cannot rule out a file indexed under another scope.
        expect(await guarded.list("other", "independent")).toMatchObject([{ id: disposable.id }]);
      } else {
        expect(await guarded.list("other", "independent")).toEqual([]);
        await expect(readFile(join(dir, disposable.id))).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(await readFile(join(dir, file.id), "utf8")).toBe("hello");
      expect(await readFile(join(dir, second.id), "utf8")).toBe("hello");
      await expect(guarded.remove("phone", "task", file.id, file.version)).rejects.toThrow(
        "attachment_in_use",
      );
      expect(await cleanup()).toBe(0);
      await expect(
        guarded.inputForAgent("phone", "task", [file.id], "New", "acp", "other-request"),
      ).rejects.toThrow("attachment_requests_invalid");
      expect(await readFile(join(dir, file.id), "utf8")).toBe("hello");
      if (damage === "missing")
        await expect(readFile(requestsPath)).rejects.toMatchObject({ code: "ENOENT" });
      else expect(await readFile(requestsPath, "utf8")).toBe(damagedDocument);
    } finally {
      age.mockRestore();
    }
    const resumed = new DatabaseSync(join(ledger, "executions.sqlite"));
    try {
      if (phase === "queued") resumed.exec("DELETE FROM claude_host_states");
      else
        resumed.exec(
          "UPDATE managed_commands SET evidence=json_set(evidence,'$.queuedSubmission.status','completed')",
        );
    } finally {
      resumed.close();
    }
    if (phase === "queued") {
      if (damage === "empty-ids")
        await expect(guarded.remove("phone", "task", file.id, file.version)).rejects.toThrow(
          "attachment_in_use",
        );
      // Restore the original pin and simulate the confirmed withdrawal, not a disappeared queue row.
      await writeFile(requestsPath, originalRequest);
      await guarded.settleUndispatched("phone", "task", "pending-request");
      await guarded.remove("phone", "task", file.id, file.version);
      await expect(readFile(join(dir, file.id))).rejects.toMatchObject({ code: "ENOENT" });
    } else {
      // The old receipt can prove a terminal turn without preserving the original IDs.
      expect(
        await guarded.settleQueued(
          owner.deviceId,
          owner.sessionId,
          "pending-request",
          "native-turn",
        ),
      ).toBe(false);
      await expect(guarded.remove("phone", "task", file.id, file.version)).rejects.toThrow(
        "attachment_in_use",
      );
    }
  });

  const settlementMatrix = (["completed", "in-flight", "unconfirmed"] as const).flatMap((phase) =>
    [
      ...(["intact", "empty", "wrong", "partial", "reversed"] as const).map((association) => ({
        association,
        indexScope: "intact" as const,
        original: "intact" as const,
      })),
      ...(["missing", "replaced", "rewritten", "index-only"] as const).map((original) => ({
        association: "intact" as const,
        indexScope: "intact" as const,
        original,
      })),
      ...(["intact", "missing", "wrong", "unlocated"] as const).flatMap((association) =>
        (["moved-device", "moved-session"] as const).map((indexScope) => ({
          association,
          indexScope,
          original: "intact" as const,
        })),
      ),
    ].flatMap((entry) =>
      (phase === "completed" ? ["settle-first", "sweep-first"] : ["sweep-first"]).map((order) => ({
        ...entry,
        phase,
        order,
      })),
    ),
  );
  it.each(settlementMatrix)(
    "protects the originals for $phase / $association / $indexScope / $original / $order",
    async ({ phase, association, indexScope, original, order }) => {
      const file = await store.upload(bytes("original A"), owner, "a.txt", "text/plain", () => {});
      const second = await store.upload(
        bytes("original B"),
        owner,
        "b.txt",
        "text/plain",
        () => {},
      );
      const decoy = await store.upload(bytes("decoy"), owner, "draft.txt", "text/plain", () => {});
      const disposable = await store.upload(
        bytes(),
        { deviceId: "other", sessionId: "other" },
        "draft.txt",
        "text/plain",
        () => {},
      );
      const requestId = "original-request";
      const ids = [file.id, second.id];
      await store.inputForAgent(owner.deviceId, owner.sessionId, ids, "Next", "acp", requestId);
      const runtime = join(dir, "backend");
      await mkdir(join(runtime, "codex-managed"), { recursive: true });
      const db = new DatabaseSync(join(runtime, "codex-managed", "executions.sqlite"));
      try {
        db.exec(`CREATE TABLE claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL);
        CREATE TABLE managed_commands(request_id TEXT PRIMARY KEY,session_id TEXT,device_id TEXT,phase TEXT,evidence TEXT,result TEXT)`);
        db.prepare("INSERT INTO claude_host_states VALUES (?,?)").run(
          "serial-session-queue:task:proof",
          JSON.stringify({
            work: [
              {
                id: "queue-id",
                requestId: "attempt",
                originRequestId: requestId,
                deviceId: owner.deviceId,
                originDeviceId: owner.deviceId,
                status: phase === "in-flight" ? "dispatched" : "succeeded",
                input:
                  association === "unlocated"
                    ? [{ type: "acpQueuedAttachmentV1", id: null }]
                    : [
                        ...(phase === "in-flight" ? [{ type: "text", text: "Next" }] : []),
                        ...[file, second].map(({ id, name, mime, size, version }) => ({
                          type: "acpQueuedAttachmentV1",
                          id,
                          name,
                          mime,
                          size,
                          version,
                        })),
                      ],
              },
            ],
          }),
        );
        db.prepare("INSERT INTO managed_commands VALUES (?,?,?,?,?,?)").run(
          requestId,
          owner.sessionId,
          owner.deviceId,
          "resolved",
          JSON.stringify({
            executionMode: "devin-print",
            operation: "queue-add",
            ...(phase !== "unconfirmed" && {
              queuedSubmission: {
                id: "queue-id",
                requestId: "attempt",
                turnId: "native-turn",
                status: phase === "completed" ? "completed" : "dispatched",
              },
            }),
          }),
          JSON.stringify({
            accepted: true,
            queuedSubmission: { id: "queue-id", clientUserMessageId: requestId },
          }),
        );
      } finally {
        db.close();
      }
      const requestsPath = join(dir, "requests.json");
      const ledger = JSON.parse(await readFile(requestsPath, "utf8"));
      if (association === "missing") await unlink(requestsPath);
      else {
        ledger.requests[0].ids = {
          intact: ids,
          empty: [],
          wrong: indexScope === "intact" ? [file.id, decoy.id] : [decoy.id, second.id],
          partial: [file.id],
          reversed: [second.id, file.id],
          unlocated: [decoy.id, second.id],
        }[association];
        await writeFile(requestsPath, JSON.stringify(ledger));
      }
      const originalPath = join(dir, file.id);
      const indexPath = join(dir, "index.json");
      const currentBytes = original === "rewritten" ? "decoy" : "replaced A";
      if (original === "missing") await rename(originalPath, join(dir, "moved-out"));
      if (original === "replaced" || original === "rewritten")
        await writeFile(originalPath, currentBytes);
      const indexedOwner = {
        deviceId: indexScope === "moved-device" ? "incorrect-device" : owner.deviceId,
        sessionId: indexScope === "moved-session" ? "incorrect-session" : owner.sessionId,
      };
      if (original === "rewritten" || original === "index-only" || indexScope !== "intact") {
        const items = JSON.parse(await readFile(indexPath, "utf8"));
        const entry = items.find((item: { id: string }) => item.id === file.id);
        Object.assign(entry, indexedOwner);
        if (original === "rewritten" || original === "index-only") entry.version = decoy.version;
        if (original === "rewritten") entry.size = decoy.size;
        await writeFile(indexPath, JSON.stringify(items));
      }
      const guarded = new AttachmentStore(dir, () => readQueuedUploadCustody(runtime));
      const cleanup = await guarded.captureSessionRemoval(indexedOwner.sessionId);
      const settle = () =>
        association === "missing"
          ? guarded.settleQueued(owner.deviceId, owner.sessionId, requestId, "native-turn")
          : settleClaudeAttachments(
              guarded,
              async () => ({
                found: true,
                status: "accepted",
                executionMode: "devin-print",
                operation: "queue-add",
                requestId,
                sessionId: owner.sessionId,
                runtimeBootId: "boot",
                completionObserved: phase === "completed",
                turnId: "native-turn",
                ack: {
                  accepted: true,
                  requestId,
                  sessionId: owner.sessionId,
                  runtimeBootId: "boot",
                  queuedSubmission: { id: "queue-id", clientUserMessageId: requestId },
                },
              }),
              owner.sessionId,
            );
      const publishes =
        phase === "completed" &&
        association === "intact" &&
        original === "intact" &&
        indexScope === "intact";
      const expectOriginals = async () => {
        if (original === "missing") {
          await expect(readFile(originalPath)).rejects.toMatchObject({ code: "ENOENT" });
          expect(await readFile(join(dir, "moved-out"), "utf8")).toBe("original A");
        } else
          expect(await readFile(originalPath, "utf8")).toBe(
            original === "replaced" || original === "rewritten" ? currentBytes : "original A",
          );
        expect(await readFile(join(dir, second.id), "utf8")).toBe("original B");
      };
      const clock = vi.spyOn(Date, "now").mockReturnValue(file.createdAt + 3 * 86_400_000);
      try {
        if (indexScope !== "intact") {
          await expect(
            guarded.remove(indexedOwner.deviceId, indexedOwner.sessionId, file.id, file.version),
          ).rejects.toThrow("attachment_in_use");
          expect(await cleanup()).toBe(0);
        }
        if (order === "sweep-first") {
          await guarded.list("other", "other");
          await expectOriginals();
        }
        expect(await settle()).toBe(publishes);
        if (
          association === "unlocated" ||
          association === "missing" ||
          (phase !== "in-flight" && association !== "intact")
        ) {
          // Without independent proof of the complete group, any file might be held.
          const restarted = new AttachmentStore(dir, () => readQueuedUploadCustody(runtime));
          clock.mockReturnValue(file.createdAt + 367 * 86_400_000);
          expect(await restarted.list("other", "other")).toMatchObject([{ id: disposable.id }]);
          await expect(
            restarted.remove("other", "other", disposable.id, disposable.version),
          ).rejects.toThrow("attachment_in_use");
          expect(await readFile(join(dir, disposable.id), "utf8")).toBe("hello");
        } else {
          expect(await guarded.list("other", "other")).toEqual([]);
          await expect(readFile(join(dir, disposable.id))).rejects.toMatchObject({
            code: "ENOENT",
          });
        }
        await expectOriginals();
        const index = JSON.parse(await readFile(join(dir, "index.json"), "utf8")) as {
          id: string;
          sent: boolean;
        }[];
        expect(index.filter((item) => item.sent).map((item) => item.id)).toEqual(
          publishes ? ids : [],
        );
        if (original === "intact")
          expect(index.some((item) => item.id === decoy.id)).toBe(!publishes);
        if (association === "missing")
          await expect(readFile(requestsPath)).rejects.toMatchObject({ code: "ENOENT" });
        else
          expect(await guarded.requestState(owner.deviceId, owner.sessionId, requestId)).toBe(
            publishes ? "settled" : "pending",
          );
        if (!publishes) {
          await expect(
            guarded.remove(owner.deviceId, owner.sessionId, second.id, second.version),
          ).rejects.toThrow("attachment_in_use");
          expect(await cleanup()).toBe(0);
          await expectOriginals();
        } else {
          await guarded.remove(owner.deviceId, owner.sessionId, file.id, file.version);
          await guarded.remove(owner.deviceId, owner.sessionId, second.id, second.version);
        }
      } finally {
        clock.mockRestore();
      }
    },
  );

  async function queueDeletionFixture(
    phase: "pending" | "unknown" | "succeeded" | "cancelled",
    agent: "devin-print" | "antigravity-acp-managed",
  ) {
    const files = await Promise.all(
      ["A", "B", "C"].map((name) =>
        store.upload(bytes(name), owner, name + ".txt", "text/plain", () => {}),
      ),
    );
    const unrelated = await store.upload(
      bytes("unrelated"),
      { deviceId: "other-device", sessionId: "other-session" },
      "draft.txt",
      "text/plain",
      () => {},
    );
    const requestId = "original-request";
    const refs = files.slice(0, 2).map(({ id, name, mime, size, version }) => ({
      type: "acpQueuedAttachmentV1",
      id,
      name,
      mime,
      size,
      version,
    }));
    await store.inputForAgent(
      owner.deviceId,
      owner.sessionId,
      refs.map(({ id }) => id),
      "Next",
      "acp",
      requestId,
    );
    const runtime = join(dir, "backend");
    const ledgerDir = join(runtime, "codex-managed");
    await mkdir(ledgerDir, { recursive: true });
    const ledgerPath = join(ledgerDir, "executions.sqlite");
    const queueKey = "serial-session-queue:task:proof";
    const db = new DatabaseSync(ledgerPath);
    db.exec(`CREATE TABLE claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE managed_commands(request_id TEXT PRIMARY KEY, session_id TEXT, device_id TEXT,
        phase TEXT, result TEXT, evidence TEXT)`);
    db.prepare("INSERT INTO managed_commands VALUES (?,?,?,?,?,?)").run(
      requestId,
      owner.sessionId,
      owner.deviceId,
      "resolved",
      JSON.stringify({
        accepted: true,
        queuedSubmission: { id: "queue-id", clientUserMessageId: requestId, requestId: "attempt" },
      }),
      JSON.stringify({
        operation: "queue-add",
        executionMode: agent,
        workspaceId: "workspace",
        ...(phase === "succeeded" && {
          queuedSubmission: {
            status: "completed",
            id: "queue-id",
            requestId: "attempt",
            turnId: "turn",
          },
        }),
      }),
    );
    db.close();
    const text = { type: "text", text: "Next" };
    function writeQueue(
      input: unknown,
      requiresAttachments: unknown = true,
      devices: { deviceId?: string; originDeviceId?: string } = {},
    ) {
      const ledger = new DatabaseSync(ledgerPath);
      try {
        ledger.prepare("INSERT OR REPLACE INTO claude_host_states VALUES (?,?)").run(
          queueKey,
          JSON.stringify({
            work: [
              {
                id: "queue-id",
                requestId: "attempt",
                kind: "queue",
                status: phase,
                originRequestId: requestId,
                deviceId: devices.deviceId ?? owner.deviceId,
                originDeviceId: devices.originDeviceId ?? owner.deviceId,
                requiresAttachments,
                input,
              },
            ],
          }),
        );
      } finally {
        ledger.close();
      }
    }
    writeQueue([text, ...refs]);
    const requestPath = join(dir, "requests.json");
    const originalRequest = await readFile(requestPath, "utf8");
    const openStore = () =>
      new AttachmentStore(dir, (pins) => readQueuedUploadCustody(runtime, pins));
    return {
      guarded: openStore(),
      openStore,
      files,
      unrelated,
      refs,
      text,
      requestPath,
      originalRequest,
      ledgerPath,
      writeQueue,
    };
  }

  const missingReferences = (["pending", "unknown"] as const).flatMap((phase) =>
    (["empty", "wrong", "partial", "missing", "intact"] as const).flatMap((binding) =>
      (["sweep", "manual", "session"] as const).flatMap((operation) =>
        (["devin-print", "antigravity-acp-managed"] as const).flatMap((agent) =>
          (["text-only", "empty-string", "invalid-reference"] as const).map((input) => ({
            phase,
            binding,
            operation,
            agent,
            input,
          })),
        ),
      ),
    ),
  );
  it.each(missingReferences)(
    "requires a delete proof with missing queue references ($phase / $binding / $operation / $agent / $input)",
    async ({ phase, binding, operation, agent, input }) => {
      const f = await queueDeletionFixture(phase, agent);
      const [a, b, c] = f.files;
      f.writeQueue(
        {
          "text-only": [f.text],
          "empty-string": "",
          "invalid-reference": [f.text, { ...f.refs[0], id: null }],
        }[input],
      );
      const requests = JSON.parse(f.originalRequest);
      if (binding === "missing") await unlink(f.requestPath);
      else {
        requests.requests[0].ids = {
          empty: [],
          wrong: [c.id, b.id],
          partial: [b.id],
          intact: [a.id, b.id],
        }[binding];
        await writeFile(f.requestPath, JSON.stringify(requests));
      }
      const clock = vi.spyOn(Date, "now").mockReturnValue(a.createdAt + 72 * 3_600_000);
      try {
        if (operation === "sweep") await f.guarded.list("other-device", "other-session");
        if (operation === "manual")
          await expect(
            f.guarded.remove(owner.deviceId, owner.sessionId, a.id, a.version),
          ).rejects.toThrow("attachment_in_use");
        if (operation === "session")
          expect(await (await f.guarded.captureSessionRemoval(owner.sessionId))()).toBe(0);
        expect(await readFile(join(dir, a.id), "utf8")).toBe("A");
        expect(await readFile(join(dir, b.id), "utf8")).toBe("B");
        expect(await readFile(join(dir, f.unrelated.id), "utf8")).toBe("unrelated");
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each(["devin-print", "antigravity-acp-managed"] as const)(
    "checks the original fingerprint even when both ledgers now list the same subset (%s)",
    async (agent) => {
      const f = await queueDeletionFixture("pending", agent);
      const [a, b] = f.files;
      f.writeQueue([f.text, f.refs[1]]);
      const request = JSON.parse(f.originalRequest);
      request.requests[0].ids = [b.id];
      await writeFile(f.requestPath, JSON.stringify(request));
      const clock = vi.spyOn(Date, "now").mockReturnValue(a.createdAt + 72 * 3_600_000);
      try {
        await f.guarded.list("other-device", "other-session");
        expect(await readFile(join(dir, a.id), "utf8")).toBe("A");
        expect(await readFile(join(dir, b.id), "utf8")).toBe("B");
        f.writeQueue([f.text, ...f.refs]);
        await writeFile(f.requestPath, f.originalRequest);
        await f.guarded.list("other-device", "other-session");
        await expect(readFile(join(dir, f.unrelated.id))).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        clock.mockRestore();
      }
    },
  );

  const conflictingUploadOwners = (["devin-print", "antigravity-acp-managed"] as const).flatMap(
    (agent) =>
      (["sweep", "manual", "session"] as const).flatMap((operation) =>
        (
          [
            "changed-origin",
            "both-work-devices",
            "missing-pin",
            "moved-pin",
            "missing-receipt",
            "wrong-receipt-item",
            "wrong-receipt-session",
            "index-moved",
            "missing-pin-moved-device",
            "missing-pin-moved-session",
            "codex-mode-empty",
            "dsh-mode-empty",
            "codex-mode-text",
            "dsh-mode-text",
            "working-device-only",
            "retired-input-no-release",
          ] as const
        ).map((conflict) => ({ agent, operation, conflict })),
      ),
  );

  it.each(conflictingUploadOwners)(
    "protects truncated originals when $conflict changes the observed owner ($agent / $operation)",
    async ({ agent, operation, conflict }) => {
      const retired = conflict === "retired-input-no-release";
      const f = await queueDeletionFixture(retired ? "cancelled" : "pending", agent);
      const [a, b] = f.files;
      const request = JSON.parse(f.originalRequest);
      request.requests[0].ids = [b.id];
      const devices =
        conflict === "changed-origin" ||
        conflict === "missing-pin" ||
        conflict === "both-work-devices"
          ? { originDeviceId: "other-device" }
          : {};
      if (conflict === "both-work-devices") Object.assign(devices, { deviceId: "other-device" });
      if (conflict === "working-device-only") Object.assign(devices, { deviceId: "other-device" });
      if (conflict === "moved-pin") request.requests[0].deviceId = "other-device";
      const wrongMode = conflict.startsWith("codex-")
        ? "codex-managed"
        : conflict.startsWith("dsh-")
          ? "dsh-follower"
          : undefined;
      if (
        conflict === "missing-receipt" ||
        conflict === "wrong-receipt-item" ||
        conflict === "wrong-receipt-session" ||
        wrongMode
      ) {
        const db = new DatabaseSync(f.ledgerPath);
        try {
          if (conflict === "missing-receipt") db.exec("DELETE FROM managed_commands");
          else if (conflict === "wrong-receipt-item")
            db.exec(
              "UPDATE managed_commands SET result=json_set(result, '$.queuedSubmission.id', 'wrong-item')",
            );
          else if (conflict === "wrong-receipt-session")
            db.exec("UPDATE managed_commands SET session_id='other-session'");
          else
            db.prepare(
              "UPDATE managed_commands SET evidence=json_set(evidence, '$.executionMode', ?)",
            ).run(wrongMode!);
        } finally {
          db.close();
        }
      }
      const input =
        retired || conflict.endsWith("-empty")
          ? ""
          : conflict.endsWith("-text")
            ? [f.text]
            : [f.text, f.refs[1]];
      f.writeQueue(input, true, devices);
      const noPin =
        conflict.startsWith("missing-pin") ||
        conflict === "missing-receipt" ||
        conflict === "wrong-receipt-item" ||
        conflict === "wrong-receipt-session" ||
        conflict === "working-device-only" ||
        wrongMode !== undefined;
      if (noPin) await unlink(f.requestPath);
      else await writeFile(f.requestPath, JSON.stringify(request));
      const indexPath = join(dir, "index.json");
      const originalIndex = await readFile(indexPath, "utf8");
      const moveIndex =
        (noPin && wrongMode === undefined) ||
        conflict === "moved-pin" ||
        conflict === "index-moved";
      const indexedOwner =
        conflict === "missing-pin-moved-session"
          ? { deviceId: owner.deviceId, sessionId: "third-session" }
          : moveIndex
            ? { deviceId: "third-device", sessionId: owner.sessionId }
            : owner;
      if (moveIndex) {
        const index = JSON.parse(originalIndex);
        Object.assign(
          index.find(({ id }: { id: string }) => id === a.id),
          indexedOwner,
        );
        await writeFile(indexPath, JSON.stringify(index));
      }
      const clock = vi.spyOn(Date, "now").mockReturnValue(a.createdAt + 72 * 3_600_000);
      try {
        if (operation === "sweep") await f.guarded.list("other-device", "other-session");
        else if (operation === "manual")
          await expect(
            f.guarded.remove(indexedOwner.deviceId, indexedOwner.sessionId, a.id, a.version),
          ).rejects.toThrow("attachment_in_use");
        else
          expect(await (await f.guarded.captureSessionRemoval(indexedOwner.sessionId))()).toBe(0);
        expect(await readFile(join(dir, a.id), "utf8")).toBe("A");
        expect(await readFile(join(dir, b.id), "utf8")).toBe("B");
        if (
          (conflict === "changed-origin" ||
            conflict.startsWith("missing-pin-moved") ||
            wrongMode) &&
          operation === "sweep"
        ) {
          if (wrongMode) {
            const db = new DatabaseSync(f.ledgerPath);
            try {
              db.prepare(
                "UPDATE managed_commands SET evidence=json_set(evidence, '$.executionMode', ?)",
              ).run(agent);
            } finally {
              db.close();
            }
          }
          f.writeQueue([f.text, ...f.refs]);
          await writeFile(f.requestPath, f.originalRequest);
          if (moveIndex) await writeFile(indexPath, originalIndex);
          expect(await f.guarded.list("other-device", "other-session")).toEqual([]);
          expect(await readFile(join(dir, a.id), "utf8")).toBe("A");
        }
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each(
    (["codex-managed", "dsh-follower"] as const).flatMap((mode) =>
      (["active input", "retired with receipt", "retired without receipt"] as const).map(
        (evidence) => ({ mode, evidence }),
      ),
    ),
  )(
    "requires independent evidence for native queue input ($mode / $evidence)",
    async ({ mode, evidence }) => {
      const active = evidence === "active input";
      const verified = evidence !== "retired without receipt";
      const f = await queueDeletionFixture(active ? "pending" : "succeeded", "devin-print");
      const file = join(dir, "local.png");
      const native =
        mode === "codex-managed"
          ? { type: "localImage", path: file }
          : {
              type: "image",
              path: file,
              sha256: "a".repeat(64),
              size: 1,
              name: "local.png",
              mediaType: "image/png",
            };
      f.writeQueue(active ? [f.text, native] : "");
      await unlink(f.requestPath);
      const db = new DatabaseSync(f.ledgerPath);
      try {
        db.prepare(
          "UPDATE managed_commands SET evidence=json_remove(json_set(evidence, '$.executionMode', ?), '$.queuedSubmission')",
        ).run(mode);
        if (evidence === "retired with receipt")
          db.prepare("INSERT INTO managed_commands VALUES (?,?,?,?,?,?)").run(
            "attempt",
            owner.sessionId,
            owner.deviceId,
            "resolved",
            JSON.stringify({ accepted: true }),
            JSON.stringify({ operation: "send", executionMode: mode, workspaceId: "workspace" }),
          );
      } finally {
        db.close();
      }
      const clock = vi.spyOn(Date, "now").mockReturnValue(f.unrelated.createdAt + 72 * 3_600_000);
      try {
        if (verified) {
          expect(await f.guarded.list("other-device", "other-session")).toEqual([]);
          await expect(readFile(join(dir, f.unrelated.id))).rejects.toMatchObject({
            code: "ENOENT",
          });
        } else {
          expect(await f.guarded.list("other-device", "other-session")).toMatchObject([
            { id: f.unrelated.id },
          ]);
        }
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each(["sweep", "manual", "session", "withdrawn"] as const)(
    "checks the receipt before releasing a pinned upload whose queue row disappeared (%s)",
    async (operation) => {
      const f = await queueDeletionFixture("pending", "devin-print");
      const [a, b] = f.files;
      const db = new DatabaseSync(f.ledgerPath);
      try {
        db.exec("DELETE FROM claude_host_states");
        if (operation === "withdrawn")
          db.prepare(
            "UPDATE managed_commands SET evidence=json_set(evidence, '$.queuedSubmission', json(?))",
          ).run(JSON.stringify({ status: "cancelled", id: "queue-id", requestId: "attempt" }));
      } finally {
        db.close();
      }
      // A settled pin on its own does not explain the disappearance of an accepted item.
      const request = JSON.parse(f.originalRequest);
      request.requests[0].settled = true;
      await writeFile(f.requestPath, JSON.stringify(request));
      const restarted = f.openStore();
      const clock = vi.spyOn(Date, "now").mockReturnValue(a.createdAt + 72 * 3_600_000);
      try {
        if (operation === "sweep") await restarted.list("other-device", "other-session");
        else if (operation === "manual")
          await expect(
            restarted.remove(owner.deviceId, owner.sessionId, a.id, a.version),
          ).rejects.toThrow("attachment_in_use");
        else if (operation === "session")
          expect(await (await restarted.captureSessionRemoval(owner.sessionId))()).toBe(0);
        else {
          await restarted.list("other-device", "other-session");
          await expect(readFile(join(dir, a.id))).rejects.toMatchObject({ code: "ENOENT" });
          return;
        }
        expect(await readFile(join(dir, a.id), "utf8")).toBe("A");
        expect(await readFile(join(dir, b.id), "utf8")).toBe("B");
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("keeps completed queue evidence after removing its proven files", async () => {
    const f = await queueDeletionFixture("succeeded", "devin-print");
    f.writeQueue(f.refs);
    expect(
      await f.guarded.settleQueued(owner.deviceId, owner.sessionId, "original-request", "turn"),
    ).toBe(true);
    const cleanup = await f.guarded.captureSessionRemoval(owner.sessionId);
    expect(await cleanup()).toBe(3);
    const restarted = f.openStore();
    expect(await restarted.requestState(owner.deviceId, owner.sessionId, "original-request")).toBe(
      "settled",
    );
    const clock = vi.spyOn(Date, "now").mockReturnValue(f.unrelated.createdAt + 72 * 3_600_000);
    try {
      expect(await restarted.list("other-device", "other-session")).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  it("holds the library when terminal references are truncated and the local proof is missing", async () => {
    const f = await queueDeletionFixture("succeeded", "devin-print");
    const [a, b] = f.files;
    f.writeQueue([f.refs[1]]);
    await unlink(f.requestPath);
    await unlink(join(dir, b.id));
    const indexPath = join(dir, "index.json");
    const index = JSON.parse(await readFile(indexPath, "utf8")) as typeof f.files;
    await writeFile(
      indexPath,
      JSON.stringify(
        index
          .filter(({ id }) => id !== b.id)
          .map((item) =>
            item.id === a.id
              ? { ...item, deviceId: "other-device", sessionId: "other-session" }
              : item,
          ),
      ),
    );
    const clock = vi.spyOn(Date, "now").mockReturnValue(f.unrelated.createdAt + 72 * 3_600_000);
    try {
      expect(await f.openStore().list("other-device", "other-session")).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: a.id })]),
      );
      expect(await readFile(join(dir, a.id), "utf8")).toBe("A");
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    ["invalid input", { text: "Next" }, false],
    ["invalid marker", "", null],
  ])(
    "keeps the originals when the queue has %s and the request file is missing",
    async (_label, input, marker) => {
      const f = await queueDeletionFixture("unknown", "devin-print");
      f.writeQueue(input, marker);
      await unlink(f.requestPath);
      const [a, b] = f.files;
      const clock = vi.spyOn(Date, "now").mockReturnValue(a.createdAt + 72 * 3_600_000);
      try {
        await f.openStore().list("other-device", "other-session");
        expect(await readFile(join(dir, a.id), "utf8")).toBe("A");
        expect(await readFile(join(dir, b.id), "utf8")).toBe("B");
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("keeps the request proof if its originals cannot all be removed during session cleanup", async () => {
    const f = await queueDeletionFixture("succeeded", "devin-print");
    expect(
      await f.guarded.settleQueued(owner.deviceId, owner.sessionId, "original-request", "turn"),
    ).toBe(true);
    const indexPath = join(dir, "index.json");
    const [a, b] = f.files;
    const index = JSON.parse(await readFile(indexPath, "utf8"));
    await writeFile(
      indexPath,
      JSON.stringify(index.filter(({ id }: { id: string }) => id !== a.id)),
    );
    const cleanup = await f.guarded.captureSessionRemoval(owner.sessionId);
    expect(await cleanup()).toBe(0);
    expect(await f.guarded.requestState(owner.deviceId, owner.sessionId, "original-request")).toBe(
      "settled",
    );
    expect(await readFile(join(dir, a.id), "utf8")).toBe("A");
    expect(await readFile(join(dir, b.id), "utf8")).toBe("B");
  });

  it("rejects terminal settlement when surviving text exposes the same truncated ID list", async () => {
    const f = await queueDeletionFixture("succeeded", "devin-print");
    const [a, b] = f.files;
    const request = JSON.parse(f.originalRequest);
    request.requests[0].ids = [b.id];
    await writeFile(f.requestPath, JSON.stringify(request));
    f.writeQueue([f.text, f.refs[1]]);
    expect(
      await f.guarded.settleQueued(owner.deviceId, owner.sessionId, "original-request", "turn"),
    ).toBe(false);
    expect(await f.guarded.requestState(owner.deviceId, owner.sessionId, "original-request")).toBe(
      "pending",
    );
    expect(await f.guarded.list(owner.deviceId, owner.sessionId)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: b.id, sent: false })]),
    );
    const clock = vi.spyOn(Date, "now").mockReturnValue(a.createdAt + 72 * 3_600_000);
    try {
      await f.guarded.list("other-device", "other-session");
      expect(await readFile(join(dir, a.id), "utf8")).toBe("A");
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps the delete fence when a missing runtime ledger is recreated without its work", async () => {
    const f = await queueDeletionFixture("unknown", "devin-print");
    const [a] = f.files;
    const clock = vi.spyOn(Date, "now").mockReturnValue(a.createdAt + 72 * 3_600_000);
    try {
      await rename(f.ledgerPath, f.ledgerPath + ".saved");
      await f.guarded.list("other-device", "other-session");
      const blank = new DatabaseSync(f.ledgerPath);
      blank.close();
      expect(await f.openStore().list("other-device", "other-session")).toMatchObject([
        { id: f.unrelated.id },
      ]);
      await unlink(f.ledgerPath);
      await rename(f.ledgerPath + ".saved", f.ledgerPath);
      expect(await f.guarded.list("other-device", "other-session")).toEqual([]);
      expect(await readFile(join(dir, a.id), "utf8")).toBe("A");
    } finally {
      clock.mockRestore();
    }
  });

  it.each(["sweep", "manual", "session"] as const)(
    "requires the indexed file version before %s deletion",
    async (operation) => {
      const item = await store.upload(bytes("A"), owner, "draft.txt", "text/plain", () => {});
      const cleanup = await store.captureSessionRemoval(owner.sessionId);
      const path = join(dir, item.id);
      await writeFile(path, "B");
      const clock = vi.spyOn(Date, "now").mockReturnValue(item.createdAt + 72 * 3_600_000);
      try {
        if (operation === "sweep") await store.list(owner.deviceId, owner.sessionId);
        if (operation === "manual")
          await expect(
            store.remove(owner.deviceId, owner.sessionId, item.id, item.version),
          ).rejects.toThrow("attachment_in_use");
        if (operation === "session") expect(await cleanup()).toBe(0);
        expect(await readFile(path, "utf8")).toBe("B");
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("streams upload, binds ownership, retains sent references across restart, and explicitly deletes", async () => {
    const uploaded = await store.upload(bytes(), owner, "notes.txt", "text/plain", () => {});
    expect(uploaded).not.toHaveProperty("path");
    await expect(store.input("other", "task", [uploaded.id], "")).rejects.toThrow(
      "attachment_not_found",
    );
    await expect(store.input("phone", "other-task", [uploaded.id], "")).rejects.toThrow(
      "attachment_not_found",
    );
    const input = await store.input("phone", "task", [uploaded.id], "Read this");
    expect(input).toEqual([
      { type: "text", text: "Read this", text_elements: [] },
      { type: "text", text: expect.stringContaining(uploaded.id), text_elements: [] },
    ]);
    store = new AttachmentStore(dir);
    expect((await store.list("phone", "task"))[0].sent).toBe(true);
    await expect(store.remove("phone", "task", uploaded.id, "wrong-version")).rejects.toThrow(
      "attachment_not_found",
    );
    await store.remove("phone", "task", uploaded.id, uploaded.version);
    expect(await store.list("phone", "task")).toEqual([]);
  });
  it("removes a deleted conversation's uploads from every device once the pins settle", async () => {
    const sent = await store.upload(bytes(), owner, "sent.txt", "text/plain", () => {});
    await store.input("phone", "task", [sent.id], "Read this");
    const pinned = await store.upload(
      bytes(),
      { deviceId: "laptop", sessionId: "task" },
      "pinned.txt",
      "text/plain",
      () => {},
    );
    await store.inputForAgent("laptop", "task", [pinned.id], "", "codex", "request-1");
    expect(await store.pendingRequests("task")).toEqual([
      { deviceId: "laptop", requestId: "request-1" },
    ]);
    const other = await store.upload(
      bytes(),
      { deviceId: "phone", sessionId: "other" },
      "other.txt",
      "text/plain",
      () => {},
    );
    const remove = await store.captureSessionRemoval("task");
    await store.settle("laptop", "task", "request-1");
    expect(await remove()).toBe(2);
    expect(await store.list("phone", "task")).toEqual([]);
    expect(await store.list("laptop", "task")).toEqual([]);
    expect(await store.pendingRequests("task")).toEqual([]);
    for (const id of [sent.id, pinned.id])
      await expect(readFile(join(dir, id))).rejects.toMatchObject({ code: "ENOENT" });
    // Another conversation's upload stays, and a restart reads a consistent index.
    store = new AttachmentStore(dir);
    expect((await store.list("phone", "other")).map((item) => item.id)).toEqual([other.id]);
  });
  const queue = (storage: AttachmentStore, id: string, requestId: string) =>
    storage.inputForAgent("phone", "task", [id], "read", "acp", requestId, undefined, {
      image: false,
      files: true,
    });

  it("protects an unresolved request from delayed deletion, including shared files and replays", async () => {
    const pinned = await store.upload(bytes(), owner, "queued.txt", "text/plain", () => {});
    await queue(store, pinned.id, "queued");
    await queue(store, pinned.id, "shared");
    await store.settle("phone", "task", "shared");
    const remove = await store.captureSessionRemoval("task");
    const fresh = await store.upload(bytes(), owner, "new.txt", "text/plain", () => {});
    expect(await remove()).toBe(0);
    store = new AttachmentStore(dir);
    expect(await store.pendingRequests("task")).toEqual([
      { deviceId: "phone", requestId: "queued" },
    ]);
    expect(await store.verifyReplay("phone", "task", [pinned.id], "read", "acp", "queued")).toBe(
      true,
    );
    expect((await store.list("phone", "task")).map((item) => item.id)).toEqual([
      pinned.id,
      fresh.id,
    ]);
    expect(await readFile(join(dir, pinned.id), "utf8")).toBe("hello");
  });

  it("does not create an empty library on a read-only startup scan", async () => {
    const absent = new AttachmentStore(join(dir, "unused"));
    expect(await absent.pendingSessions()).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });

  it("publishes requests under the same OS lease across independent writers", async () => {
    const file = await store.upload(bytes(), owner, "queued.txt", "text/plain", () => {});
    const writer = store as unknown as { saveRequests(value: unknown): Promise<void> };
    const publish = writer.saveRequests.bind(store);
    vi.spyOn(writer, "saveRequests").mockImplementationOnce(async (value) => {
      expect(() => {
        const release = acquirePortableFileLease(join(dir, "store.lock"));
        release();
      }).toThrow("session-managed-by-another-runtime");
      await publish(value);
    });
    await queue(store, file.id, "first");
    acquirePortableFileLease(join(dir, "store.lock"))();
  });

  it("serializes a pin with deletion, replay and a second pin through an alias of the same library", async () => {
    const root = join(dir, "library");
    store = new AttachmentStore(root);
    const file = await store.upload(bytes(), owner, "queued.txt", "text/plain", () => {});
    const alias = join(dir, "alias");
    await symlink(root, alias, "junction");
    const other = new AttachmentStore(alias);
    let resume!: () => void;
    const blocked = new Promise<void>((resolve) => {
      resume = resolve;
    });
    let enter!: () => void;
    const saving = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const files = store as unknown as { saveRequests(value: unknown): Promise<void> };
    const save = files.saveRequests.bind(store);
    vi.spyOn(files, "saveRequests").mockImplementationOnce(async (value) => {
      enter();
      await blocked;
      return save(value);
    });
    const first = queue(store, file.id, "first");
    await saving;
    const replay = other.verifyReplay("phone", "task", [file.id], "read", "acp", "first");
    const removal = other.remove("phone", "task", file.id, file.version).catch((error) => error);
    const clock = vi.spyOn(Date, "now").mockReturnValue(file.createdAt + 72 * 3600_000);
    const sweep = other.list("phone", "task");
    const second = queue(other, file.id, "second");
    const results = Promise.allSettled([first, second]);
    try {
      // Independent libraries must make progress while this library is busy.
      const independent = new AttachmentStore(join(dir, "independent"));
      const otherFile = await independent.upload(
        bytes(),
        owner,
        "other.txt",
        "text/plain",
        () => {},
      );
      await queue(independent, otherFile.id, "independent");
    } finally {
      resume();
      await results;
      clock.mockRestore();
    }
    expect(await replay).toBe(true);
    expect(await removal).toMatchObject({ code: "attachment_in_use" });
    expect(await sweep).toEqual([file]);
    await Promise.all([first, second]);
    expect(await new AttachmentStore(root).pendingRequests("task")).toEqual([
      { deviceId: "phone", requestId: "first" },
      { deviceId: "phone", requestId: "second" },
    ]);
    expect(await readFile(join(root, file.id), "utf8")).toBe("hello");
  });

  it.each(["save", "saveRequests"] as const)(
    "keeps the ACP pin recoverable across an interrupted %s at dispatch completion",
    async (failure) => {
      const file = await store.upload(bytes(), owner, "queued.txt", "text/plain", () => {});
      await queue(store, file.id, "queued");
      const documents = store as unknown as Record<typeof failure, () => Promise<void>>;
      vi.spyOn(documents, failure).mockRejectedValueOnce(new Error("interrupted"));
      await expect(store.settle("phone", "task", "queued")).rejects.toThrow("interrupted");
      store = new AttachmentStore(dir);
      expect(await store.pendingSessions()).toEqual(["task"]);
      expect(await store.list("phone", "task")).toEqual([
        { ...file, sent: failure === "saveRequests" },
      ]);
      await expect(store.remove("phone", "task", file.id, file.version)).rejects.toThrow(
        "attachment_in_use",
      );
      await store.settle("phone", "task", "queued");
      expect(await store.pendingSessions()).toEqual([]);
      expect(await store.list("phone", "task")).toEqual([{ ...file, sent: true }]);
    },
  );

  it("ages out withdrawn ACP drafts only after the last pin, never an earlier delivered file", async () => {
    const abandoned = await store.upload(bytes(), owner, "cancelled.txt", "text/plain", () => {});
    const sent = await store.upload(bytes(), owner, "sent.txt", "text/plain", () => {});
    await queue(store, abandoned.id, "one");
    await queue(store, abandoned.id, "two");
    await queue(store, sent.id, "delivered");
    await store.settle("phone", "task", "delivered");
    await queue(store, sent.id, "reused");
    await store.settleUndispatched("phone", "task", "reused");
    await store.settleUndispatched("phone", "task", "one");
    expect(await store.list("phone", "task")).toEqual([abandoned, { ...sent, sent: true }]);
    const index = JSON.parse(await readFile(join(dir, "index.json"), "utf8"));
    await writeFile(
      join(dir, "index.json"),
      JSON.stringify(index.map((i: object) => ({ ...i, createdAt: 0 }))),
    );
    store = new AttachmentStore(dir);
    expect(await store.pendingSessions()).toEqual(["task"]);
    expect((await store.list("phone", "task")).map((item) => item.id)).toEqual([
      abandoned.id,
      sent.id,
    ]);
    await store.settleUndispatched("phone", "task", "two");
    expect(await store.pendingSessions()).toEqual([]);
    expect((await store.list("phone", "task")).map((item) => item.id)).toEqual([sent.id]);
    await expect(readFile(join(dir, abandoned.id))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await store.verifyReplay("phone", "task", [abandoned.id], "read", "acp", "two")).toBe(
      true,
    );
  });

  it("fails on revocation during transfer and removes partial data", async () => {
    await expect(
      store.upload(bytes(), owner, "n.txt", "text/plain", () => {
        throw new Error("revoked");
      }),
    ).rejects.toThrow("revoked");
    expect(await store.list("phone", "task")).toEqual([]);
  });
  it("rejects filenames with path traversal and more than ten inputs", async () => {
    await expect(store.upload(bytes(), owner, "../secret", "text/plain", () => {})).rejects.toThrow(
      "invalid_attachment_name",
    );
    await expect(
      store.input(
        "phone",
        "task",
        Array.from({ length: 11 }, (_, i) => String(i)),
        "",
      ),
    ).rejects.toThrow("invalid_attachments");
  });
  it("rejects changed content and symlink substitutions", async () => {
    const item = await store.upload(bytes(), owner, "n.txt", "text/plain", () => {});
    await writeFile(join(dir, item.id), "other");
    await expect(store.input("phone", "task", [item.id], "")).rejects.toThrow("attachment_changed");
    await unlink(join(dir, item.id));
    await writeFile(join(dir, "outside"), "hello");
    await symlink(join(dir, "outside"), join(dir, item.id));
    await expect(store.input("phone", "task", [item.id], "")).rejects.toThrow("attachment_changed");
  });
  it("removes stale drafts while retaining sent uploads", async () => {
    const a = await store.upload(bytes(), owner, "a.txt", "text/plain", () => {});
    const b = await store.upload(bytes(), owner, "b.txt", "text/plain", () => {});
    await store.input("phone", "task", [b.id], "");
    const index = JSON.parse(await readFile(join(dir, "index.json"), "utf8"));
    await writeFile(
      join(dir, "index.json"),
      JSON.stringify(index.map((i: object) => ({ ...i, createdAt: 0 }))),
    );
    expect((await store.list("phone", "task")).map((i) => i.id)).toEqual([b.id]);
    await expect(readFile(join(dir, a.id))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("rejects oversized streaming upload without buffering it", async () => {
    async function* large() {
      for (let i = 0; i < 26; i++) yield Buffer.alloc(1024 * 1024);
    }
    await expect(
      store.upload(large(), owner, "large.bin", "application/octet-stream", () => {}),
    ).rejects.toThrow("attachment_too_large");
    expect(await store.list("phone", "task")).toEqual([]);
  });
  it("retains uploads when the runtime ledger is absent even after the draft expiry", async () => {
    const item = await store.upload(bytes(), owner, "draft.txt", "text/plain", () => {});
    const clock = vi.spyOn(Date, "now").mockReturnValue(item.createdAt + 367 * 86_400_000);
    const guarded = new AttachmentStore(dir, () => readQueuedUploadCustody(join(dir, "absent")));
    try {
      expect(await guarded.list(owner.deviceId, owner.sessionId)).toMatchObject([{ id: item.id }]);
      await expect(
        guarded.remove(owner.deviceId, owner.sessionId, item.id, item.version),
      ).rejects.toThrow("attachment_in_use");
      expect(await (await guarded.captureSessionRemoval(owner.sessionId))()).toBe(0);
      expect(await readFile(join(dir, item.id), "utf8")).toBe("hello");
    } finally {
      clock.mockRestore();
    }
  });
  it("retains files missing from both indexes and includes their bytes in the host quota", async () => {
    const item = await store.upload(bytes(), owner, "a.txt", "text/plain", () => {});
    const index = JSON.parse(await readFile(join(dir, "index.json"), "utf8"));
    await writeFile(
      join(dir, "index.json"),
      JSON.stringify(
        index.map((i: object) => ({ ...i, size: 2 * 1024 * 1024 * 1024 - 8, sent: true })),
      ),
    );
    const orphan = "12345678-1234-1234-1234-123456789012";
    await writeFile(join(dir, orphan), "partial");
    await expect(store.upload(bytes(), owner, "b.txt", "text/plain", () => {})).rejects.toThrow(
      "attachment_storage_full",
    );
    expect(await readFile(join(dir, orphan), "utf8")).toBe("partial");
    expect((await store.list("phone", "task"))[0].id).toBe(item.id);
  });
  it("converts pure image and file inputs to Claude blocks without Codex fields", async () => {
    const image = await store.upload(binary(png), owner, "one.png", "image/png", () => {});
    const file = await store.upload(bytes(), owner, "notes.txt", "text/plain", () => {});
    expect(
      await store.inputForAgent("phone", "task", [image.id], "", "claude", "image-request"),
    ).toEqual([
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: png.toString("base64") },
      },
    ]);
    const input = await store.inputForAgent(
      "phone",
      "task",
      [file.id],
      "",
      "claude",
      "file-request",
    );
    expect(input).toEqual([{ type: "text", text: expect.stringContaining(file.id) }]);
    expect(input[0].text).toContain("[notes.txt](file:");
  });
  it("projects only host-resolved ACP uploads for the provider's native handshake", async () => {
    const file = await store.upload(bytes(), owner, "notes.txt", "text/plain", () => {});
    await expect(store.input("other", "task", [file.id], "", "acp")).rejects.toThrow(
      "attachment_not_found",
    );
    expect(await store.input("phone", "task", [file.id], "open", "acp")).toEqual([
      { type: "text", text: "open" },
      {
        type: "acpAttachment",
        id: file.id,
        name: "notes.txt",
        mime: "text/plain",
        size: file.size,
        version: file.version,
      },
    ]);
  });
  it("uses a Markdown link for an image with no native raster format", async () => {
    const image = await store.upload(
      bytes("<svg></svg>"),
      owner,
      "icon [draft].svg",
      "image/svg+xml",
      () => {},
    );
    for (const agent of ["codex", "claude", "dsh"] as const) {
      const input = await store.input("phone", "task", [image.id], "", agent);
      expect(input[0]).toMatchObject({ type: "text", text: expect.stringContaining("file:") });
      expect(input[0].text).toContain("User attached file [icon \\[draft\\].svg]");
    }
  });
  it("links terminal files and images from an ignored folder under the verified cwd", async () => {
    const cwd = await terminalWorkspace("work tree (staging)");
    const image = await store.upload(binary(png), owner, "pasted", "image/png", () => {});
    const file = await store.upload(bytes(), owner, "notes [today].txt", "text/plain", () => {});
    const input = await store.inputForTerminal(
      "phone",
      "task",
      [file.id, image.id],
      "Look at these",
      cwd,
      "terminal-request",
    );
    expect(input).toMatchObject({ type: "claude-terminal-attachments", cwd });
    expect(input.text).toMatch(/^Look at these\n\nUser attached file/);
    expect(input.text).toContain("User attached file [notes \\[today\\].txt]");
    expect(input.text).toContain("User attached file [pasted]");
    const files = terminalFiles(input.text);
    expect(files.map((file) => dirname(dirname(file)))).toEqual([cwd, cwd]);
    expect(files.map((file) => extname(file))).toEqual([".txt", ".png"]);
    expect(await readFile(files[0], "utf8")).toBe("hello");
    expect(await readFile(files[1])).toEqual(png);
    for (const file of files)
      expect(await readFile(join(dirname(file), ".gitignore"), "utf8")).toBe("*\n");
    expect((await store.list("phone", "task")).every((item) => !("terminalCopy" in item))).toBe(
      true,
    );
  });

  it("keeps stable terminal paths and pins across restart and rejects changed scope", async () => {
    const cwd = await terminalWorkspace();
    const other = await terminalWorkspace("other work tree");
    const file = await store.upload(bytes(), owner, "note.md", "text/plain", () => {});
    await expect(
      store.inputForTerminal("other", "task", [file.id], "", cwd, "wrong-owner"),
    ).rejects.toThrow("attachment_not_found");
    await expect(
      store.inputForTerminal("phone", "other-task", [file.id], "", cwd, "wrong-session"),
    ).rejects.toThrow("attachment_not_found");
    expect(await readdir(cwd)).toEqual([]);
    const first = await store.inputForTerminal("phone", "task", [file.id], "First", cwd, "request");
    store = new AttachmentStore(dir);
    await expect(
      store.inputForTerminal("phone", "task", [file.id], "First", cwd, "request"),
    ).resolves.toEqual(first);
    expect(await readdir(cwd)).toHaveLength(1);
    await expect(
      store.inputForTerminal("phone", "task", [file.id], "First", other, "request"),
    ).rejects.toThrow("attachment_request_conflict");
    await expect(
      store.inputForTerminal("phone", "task", [file.id], "Other", other, "new"),
    ).rejects.toThrow("attachment_workspace_changed");
    await expect(
      store.verifyReplay("phone", "task", [file.id], "First", "claude-terminal", "request"),
    ).resolves.toBe(true);
    await expect(
      store.verifyReplay("phone", "task", [file.id], "Other", "claude-terminal", "request"),
    ).rejects.toThrow("attachment_request_conflict");
    await expect(store.remove("phone", "task", file.id, file.version)).rejects.toThrow(
      "attachment_in_use",
    );
    await store.settle("phone", "task", "request");
    expect(await readFile(terminalFiles(first.text)[0], "utf8")).toBe("hello");
    await store.remove("phone", "task", file.id, file.version);
    expect(await readdir(cwd)).toEqual([]);
    await expect(
      store.verifyReplay("phone", "task", [file.id], "First", "claude-terminal", "request"),
    ).resolves.toBe(true);
  });

  it("cleans new terminal files if the rendered prompt exceeds the bridge limit", async () => {
    const cwd = await terminalWorkspace();
    const file = await store.upload(bytes(), owner, "notes.txt", "text/plain", () => {});
    await expect(
      store.inputForTerminal(
        "phone",
        "task",
        [file.id],
        "x".repeat(SESSION_MESSAGE_LIMITS.bytes),
        cwd,
        "large",
      ),
    ).rejects.toThrow("attachments_too_large");
    expect(await readdir(cwd)).toEqual([]);
    expect(await store.pendingRequests("task")).toEqual([]);
    expect((await store.list("phone", "task"))[0].sent).toBe(false);
    await expect(store.input("phone", "task", [file.id], "", "claude-terminal")).rejects.toThrow(
      "attachment_workspace_unavailable",
    );
  });

  it("refuses a symlinked cwd and preserves user files if a staged directory is replaced", async () => {
    const cwd = await terminalWorkspace();
    const outside = await terminalWorkspace("outside");
    const alias = join(dir, "alias");
    await symlink(outside, alias, "junction");
    const file = await store.upload(bytes(), owner, "note.txt", "text/plain", () => {});
    await expect(
      store.inputForTerminal("phone", "task", [file.id], "", alias, "symlink"),
    ).rejects.toThrow("attachment_workspace_changed");
    expect(await readdir(outside)).toEqual([]);
    const staged = await store.inputForTerminal("phone", "task", [file.id], "", cwd, "staged");
    const [copy] = terminalFiles(staged.text);
    const folder = dirname(copy);
    await rename(folder, join(cwd, "archived"));
    await symlink(outside, folder, "junction");
    await writeFile(join(outside, ".gitignore"), "*\n");
    await writeFile(join(outside, file.id + ".txt"), "hello");
    await expect(
      store.inputForTerminal("phone", "task", [file.id], "", cwd, "staged"),
    ).rejects.toThrow("attachment_workspace_changed");
    const remove = await store.captureSessionRemoval("task");
    await remove();
    expect(await readFile(join(outside, file.id + ".txt"), "utf8")).toBe("hello");
    expect(await readFile(join(outside, ".gitignore"), "utf8")).toBe("*\n");
  });
  it("preserves Codex localImage encoding", async () => {
    const image = await store.upload(binary(png), owner, "one.png", "image/png", () => {});
    expect(
      await store.inputForAgent("phone", "task", [image.id], "look", "codex", "codex-request"),
    ).toEqual([
      { type: "text", text: "look", text_elements: [] },
      { type: "localImage", path: expect.stringContaining(image.id) },
    ]);
  });
  it("hands DeepSeek Harness checked image files and other files as Markdown links", async () => {
    const image = await store.upload(binary(png), owner, "one.png", "image/png", () => {});
    const file = await store.upload(bytes(), owner, "notes.txt", "text/plain", () => {});
    const input = await store.input("phone", "task", [image.id, file.id], "look", "dsh");
    expect(input).toEqual([
      { type: "text", text: "look" },
      {
        type: "image",
        path: expect.stringContaining(image.id),
        sha256: image.version,
        size: png.length,
        mediaType: "image/png",
        name: "one.png",
      },
      { type: "text", text: expect.stringContaining(file.id) },
    ]);
    expect(input[2].text).toContain("[notes.txt](file:");
    // An image whose bytes are not what its type says is refused, as it is for Claude.
    const spoofed = await store.upload(binary(png), owner, "two.jpg", "image/jpeg", () => {});
    await expect(store.input("phone", "task", [spoofed.id], "", "dsh")).rejects.toThrow(
      "invalid_attachment_image",
    );
  });
  it("rejects MIME spoofing and invalid native raster dimensions before pinning", async () => {
    const oversized = Buffer.from(png);
    oversized.writeUInt32BE(8001, 16);
    for (const [value, mime] of [
      [png, "image/jpeg"],
      [png, "text/plain"],
      [Buffer.from("fake"), "image/png"],
      [oversized, "image/png"],
    ] as const) {
      const image = await store.upload(binary(value), owner, "img", mime, () => {});
      await expect(
        store.inputForAgent("phone", "task", [image.id], "", "claude", image.id),
      ).rejects.toThrow("invalid_attachment_image");
      await store.remove("phone", "task", image.id, image.version);
    }
    expect(await store.pendingRequests("task")).toEqual([]);
  });
  it("enforces per-image and aggregate Claude limits independently of the upload limit", async () => {
    const large = await store.upload(
      binary(Buffer.concat([png, Buffer.alloc(4 * 1024 * 1024)])),
      owner,
      "large.png",
      "image/png",
      () => {},
    );
    await expect(
      store.inputForAgent("phone", "task", [large.id], "", "claude", "too-large"),
    ).rejects.toThrow("claude_images_too_large");
    const images = [];
    for (let index = 0; index < 4; index++)
      images.push(
        await store.upload(
          binary(Buffer.concat([png, Buffer.alloc(3 * 1024 * 1024)])),
          owner,
          `${index}.png`,
          "image/png",
          () => {},
        ),
      );
    await expect(
      store.inputForAgent(
        "phone",
        "task",
        images.map((image) => image.id),
        "",
        "claude",
        "total-large",
      ),
    ).rejects.toThrow("claude_images_too_large");
    expect(await store.pendingRequests("task")).toEqual([]);
  });
  it("pins unknown requests across restart and aging; settles only matching owner and request", async () => {
    const item = await store.upload(bytes(), owner, "n.txt", "text/plain", () => {});
    await store.inputForAgent("phone", "task", [item.id], "", "claude", "pending");
    store = new AttachmentStore(dir);
    const index = JSON.parse(await readFile(join(dir, "index.json"), "utf8"));
    // Simulate a crash after durable pinning but before the sent flag persisted.
    await writeFile(
      join(dir, "index.json"),
      JSON.stringify(index.map((i: object) => ({ ...i, sent: false, createdAt: 0 }))),
    );
    expect((await store.list("phone", "task"))[0].id).toBe(item.id);
    expect(await store.pendingRequests("task")).toEqual([
      { deviceId: "phone", requestId: "pending" },
    ]);
    await store.settle("other", "task", "pending");
    await store.settle("phone", "other-task", "pending");
    await expect(store.remove("phone", "task", item.id, item.version)).rejects.toThrow(
      "attachment_in_use",
    );
    await store.settle("phone", "task", "pending");
    await store.settle("phone", "task", "pending");
    expect(await store.pendingRequests("task")).toEqual([]);
    await store.remove("phone", "task", item.id, item.version);
  });
  it("rejects a changed duplicate request while preserving original pins, including another active request", async () => {
    const item = await store.upload(bytes(), owner, "n.txt", "text/plain", () => {});
    const expected = await store.inputForAgent(
      "phone",
      "task",
      [item.id],
      "one",
      "claude",
      "first",
    );
    expect(await store.inputForAgent("phone", "task", [item.id], "one", "claude", "first")).toEqual(
      expected,
    );
    await expect(
      store.inputForAgent("phone", "task", [item.id], "two", "claude", "first"),
    ).rejects.toThrow("attachment_request_conflict");
    await store.inputForAgent("phone", "task", [item.id], "two", "claude", "second");
    await store.settle("phone", "task", "first");
    await expect(store.remove("phone", "task", item.id, item.version)).rejects.toThrow(
      "attachment_in_use",
    );
    await expect(
      store.inputForAgent("phone", "task", [item.id], "one", "claude", "first"),
    ).rejects.toThrow("attachment_request_settled");
    await store.settle("phone", "task", "second");
    await store.remove("phone", "task", item.id, item.version);
  });
  it("fails closed on corrupt request metadata instead of deleting possibly referenced data", async () => {
    const item = await store.upload(bytes(), owner, "n.txt", "text/plain", () => {});
    await store.inputForAgent("phone", "task", [item.id], "", "claude", "pending");
    await writeFile(join(dir, "requests.json"), '{"schemaVersion":2,"requests":[]}');
    await expect(store.remove("phone", "task", item.id, item.version)).rejects.toThrow(
      "attachment_requests_invalid",
    );
    expect(await readFile(join(dir, item.id), "utf8")).toBe("hello");
  });
  it("retains pinned files if the attachment index is lost", async () => {
    const item = await store.upload(bytes(), owner, "n.txt", "text/plain", () => {});
    await store.inputForAgent("phone", "task", [item.id], "", "claude", "pending");
    await unlink(join(dir, "index.json"));
    store = new AttachmentStore(dir);
    await expect(store.list("phone", "task")).rejects.toThrow(
      "attachment_index_missing_references",
    );
    expect(await readFile(join(dir, item.id), "utf8")).toBe("hello");
  });
  it("checks settled replay fingerprints after deletion without recreating pins", async () => {
    const item = await store.upload(bytes(), owner, "n.txt", "text/plain", () => {});
    await store.inputForAgent("phone", "task", [item.id], "original", "claude", "request");
    await store.settle("phone", "task", "request");
    await store.remove("phone", "task", item.id, item.version);
    store = new AttachmentStore(dir);
    expect(
      await store.verifyReplay("phone", "task", [item.id], "original", "claude", "request"),
    ).toBe(true);
    expect(
      await store.verifyReplay("other", "task", [item.id], "original", "claude", "request"),
    ).toBe(false);
    expect(
      await store.verifyReplay("phone", "other", [item.id], "original", "claude", "request"),
    ).toBe(false);
    expect(
      await store.verifyReplay("phone", "task", [item.id], "original", "claude", "missing"),
    ).toBe(false);
    await expect(
      store.verifyReplay("phone", "task", [item.id], "changed", "claude", "request"),
    ).rejects.toThrow("attachment_request_conflict");
    await expect(
      store.verifyReplay("phone", "task", [], "original", "claude", "request"),
    ).rejects.toThrow("attachment_request_conflict");
    await expect(
      store.verifyReplay("phone", "task", [item.id], "original", "codex", "request"),
    ).rejects.toThrow("attachment_request_conflict");
    expect(await store.pendingRequests("task")).toEqual([]);
  });
  it("rejects wrong owners and drift before adding a Claude request reference", async () => {
    const item = await store.upload(bytes(), owner, "n.txt", "text/plain", () => {});
    await expect(
      store.inputForAgent("other", "task", [item.id], "", "claude", "wrong-owner"),
    ).rejects.toThrow("attachment_not_found");
    await expect(
      store.inputForAgent("phone", "elsewhere", [item.id], "", "claude", "wrong-session"),
    ).rejects.toThrow("attachment_not_found");
    await writeFile(join(dir, item.id), "drift");
    await expect(
      store.inputForAgent("phone", "task", [item.id], "", "claude", "drift"),
    ).rejects.toThrow("attachment_changed");
    expect(await store.pendingRequests("task")).toEqual([]);
  });
});
