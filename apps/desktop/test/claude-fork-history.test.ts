// @vitest-environment node
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { readClaudeForkHistory } from "../../../packages/backend/src/agents/claude/claude-fork-history";
import {
  ClaudeHostStateStore,
  claudeCommandFingerprintInput,
} from "../../../packages/backend/src/agents/claude/claude-host-state";
import { prepareClaudeLeadFork } from "../../../packages/backend/src/agents/claude/claude-lead-fork-evidence";
import {
  LeadRegistry,
  defaultLeadScope,
} from "../../../packages/backend/src/orchestration-registry";
import { LeadReportPumps } from "../../../packages/backend/src/orchestration/lead-report-pumps";
import { LeadReportTransfers } from "../../../packages/backend/src/orchestration/lead-report-transfer";
import { bindControlReceipt } from "../../../packages/backend/src/sessions/control-receipts";

import {
  openSessionLog,
  SESSION_LOG_BLOCK_BYTES,
} from "../../../packages/backend/src/session-log-reader";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

it("finds only the appropriate native cutoff in the tail of a sparse 1 GiB transcript", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ak-claude-fork-tail-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const transcript = path.join(root, "fixture.jsonl");
  const sessionId = randomUUID();
  const user = randomUUID();
  const assistant = randomUUID();
  const next = randomUUID();
  const tail = Buffer.from(
    "\n" +
      [
        { type: "user", sessionId, uuid: user },
        { type: "assistant", sessionId, uuid: assistant, message: { stop_reason: "end_turn" } },
        { type: "user", sessionId, uuid: next },
        { type: "unknown", sessionId, data: "x".repeat(128 * 1024) },
        { type: "assistant", sessionId: randomUUID(), uuid: randomUUID() },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n"),
  );
  const fd = openSync(transcript, "w");
  try {
    // Leave a sparse prefix and make the final row valid even without a newline.
    writeSync(fd, tail, 0, tail.length, 1024 ** 3 - tail.length);
  } finally {
    closeSync(fd);
  }
  const started = performance.now();
  let finished = false;
  const read = readClaudeForkHistory(transcript, sessionId, /^[0-9a-f-]{36}$/, true).finally(() => {
    finished = true;
  });
  await setImmediate();
  expect(finished).toBe(false);
  expect(await read).toMatchObject({ anchor: { type: "user", uuid: next }, userUuid: next });
  expect(
    await readClaudeForkHistory(transcript, sessionId, /^[0-9a-f-]{36}$/, false),
  ).toMatchObject({ anchor: { type: "assistant", uuid: assistant }, userUuid: next });
  expect(performance.now() - started).toBeLessThan(1000);
});

it("does not admit a fork cutoff from earlier cached bytes after a rewrite and append", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ak-claude-fork-proof-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const transcript = path.join(root, "fixture.jsonl");
  const sessionId = randomUUID();
  const stale = randomUUID();
  const current = randomUUID();
  const row = (uuid: string) =>
    JSON.stringify({ type: "assistant", sessionId, uuid, message: { stop_reason: "end_turn" } }) +
    "\n";
  const spacer = " ".repeat(SESSION_LOG_BLOCK_BYTES - 1) + "\n";
  const first = spacer + row(stale) + spacer;
  writeFileSync(transcript, first);
  const snapshot = await openSessionLog(transcript);
  try {
    const size = Buffer.byteLength(first);
    expect((await snapshot.read(Buffer.alloc(size), 0, size, 0)).bytesRead).toBe(size);
  } finally {
    await snapshot.close();
  }
  const fd = openSync(transcript, "r+");
  try {
    const replacement = Buffer.from(row(current));
    writeSync(fd, replacement, 0, replacement.length, SESSION_LOG_BLOCK_BYTES);
  } finally {
    closeSync(fd);
  }
  appendFileSync(transcript, "\n");
  expect(await readClaudeForkHistory(transcript, sessionId, /^[0-9a-f-]{36}$/, true)).toMatchObject(
    { anchor: { uuid: current } },
  );
});

it("reads the exact saved fork cutoff after a newer turn has finished", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ak-claude-saved-fork-cutoff-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const transcript = path.join(root, "fixture.jsonl");
  const sessionId = randomUUID();
  const earlier = randomUUID();
  const later = randomUUID();
  const cutoffTime = "2026-12-04T12:01:00.000Z";
  const otherSession = { type: "assistant", sessionId: randomUUID(), uuid: earlier };
  writeFileSync(
    transcript,
    [
      {
        type: "assistant",
        sessionId,
        uuid: earlier,
        timestamp: cutoffTime,
        message: { stop_reason: "end_turn" },
      },
      { ...otherSession, timestamp: "2026-12-04T12:02:00.000Z" },
      {
        type: "assistant",
        sessionId,
        uuid: later,
        timestamp: "2026-12-04T12:03:00.000Z",
        message: { stop_reason: "end_turn" },
      },
    ]
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  const uuid = /^[0-9a-f-]{36}$/;
  await expect(readClaudeForkHistory(transcript, sessionId, uuid, true)).resolves.toMatchObject({
    anchor: { uuid: later },
  });
  await expect(
    readClaudeForkHistory(transcript, sessionId, uuid, true, earlier),
  ).resolves.toMatchObject({ anchor: { uuid: earlier, timestamp: cutoffTime } });
  await expect(
    readClaudeForkHistory(transcript, sessionId, uuid, true, randomUUID()),
  ).resolves.toMatchObject({ anchor: undefined });
});

it.each([
  ["paired device forks and transfers", "paired", "paired"],
  ["desktop forks and transfers", "desktop-local", "agentkib-local-owner"],
  ["desktop forks as local owner and transfers", "agentkib-local-owner", "desktop-local"],
])(
  "uses the device-bound fork receipt and rechecks the saved lineage: %s",
  async (_scenario, forkDeviceId, transferDeviceId) => {
    const root = mkdtempSync(path.join(tmpdir(), "ak-claude-lead-fork-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const source = { id: "source", nativeId: randomUUID(), workspace: root, workspaceId: "alpha" };
    const forkId = randomUUID();
    const anchor = randomUUID();
    let fork = {
      ...source,
      id: forkId,
      nativeId: forkId,
      forkCutoff: anchor,
      forkSourceNativeId: source.nativeId,
    };
    const timestamp = "2026-12-04T12:01:00.000Z";
    const transcript = path.join(root, "source.jsonl");
    const original =
      JSON.stringify({
        type: "assistant",
        uuid: anchor,
        sessionId: source.nativeId,
        timestamp,
        message: { stop_reason: "end_turn" },
      }) + "\n";
    writeFileSync(transcript, original);
    const host = new ClaudeHostStateStore(root, "fork-handoff-test");
    const request = {
      operation: "fork",
      requestId: forkId,
      sessionId: source.id,
      deviceId: forkDeviceId,
      runtimeBootId: host.bootId,
    };
    const receipt = bindControlReceipt(root, forkId, claudeCommandFingerprintInput(request));
    expect(
      receipt.claim(source.id, forkDeviceId, {
        operation: request.operation,
        executionMode: "claude-managed",
        workspaceId: source.workspaceId,
        runtimeBootId: host.bootId,
      }),
    ).toBeNull();
    receipt.dispatch();
    expect(
      host.command(
        source.id,
        request,
        source.workspaceId,
        () => ({ sessionId: forkId, forkSourceSessionId: source.nativeId }),
        true,
      ),
    ).toMatchObject({ accepted: true, completed: true, requestId: forkId });
    const lookup = (id: string) => (id === source.id ? source : id === forkId ? fork : null);
    const probe = (deviceId: string) =>
      prepareClaudeLeadFork(
        root,
        { sessionId: source.id, targetSessionId: forkId, deviceId },
        lookup,
        { verifiedClaudeControlTarget: () => transcript },
      );
    await expect(probe("other-device")).rejects.toThrow("fork-request-conflict");
    await expect(probe(forkDeviceId === "paired" ? "desktop-local" : "paired")).rejects.toThrow(
      "fork-request-conflict",
    );
    const verified = await probe(transferDeviceId);
    expect(verified).toMatchObject({ workspaceId: "alpha", forkCutoffAt: Date.parse(timestamp) });
    expect(verified.assertCurrent).not.toThrow();
    const registry = new LeadRegistry(root, "fork-handoff-test");
    registry.create({
      sessionId: source.id,
      deviceId: "original-lead-device",
      createdAt: timestamp,
      scope: defaultLeadScope([source.workspaceId]),
    });
    const before = registry.get(source.id)!;
    const transfers = new LeadReportTransfers(
      registry,
      { queued: async () => [], check: async () => "clear" },
      () => {},
    );
    await expect(
      transfers.handoff(
        new LeadReportPumps(),
        {
          operation: "lead-transfer",
          sessionId: source.id,
          targetSessionId: forkId,
          requestId: randomUUID(),
          expectedLeadCreatedAt: before.createdAt,
          expectedRevision: before.revision,
        },
        {
          authority: {
            deviceId: transferDeviceId,
            allowedWorkspaces: [source.workspaceId],
            hasGrant: () => true,
            assertCurrent: () => {},
          },
          sourceWorkspaceId: source.workspaceId,
          targetWorkspaceId: fork.workspaceId,
          currentWorkspace: (id) => lookup(id)?.workspaceId,
          probeTarget: () => probe(transferDeviceId),
        },
        {
          tasks: [
            { text: "Before fork", at: Date.parse(timestamp) - 1 },
            { text: "After fork", at: Date.parse(timestamp) + 1 },
          ],
          reviews: [],
          pendingReports: 0,
          unconfirmedReports: [],
        },
        () => true,
      ),
    ).resolves.toMatchObject({ result: { accepted: true, targetSessionId: forkId } });
    expect(registry.get(source.id)).toBeNull();
    const transferred = registry.get(forkId);
    expect(transferred).toMatchObject({
      previousLeadSessionId: source.id,
      deviceId: before.deviceId,
    });
    expect(transferred?.reportDeliveries?.[0]?.text).toContain("After fork");
    expect(transferred?.reportDeliveries?.[0]?.text).not.toContain("Before fork");
    expect(readFileSync(transcript, "utf8")).toBe(original);
    fork = { ...fork, forkCutoff: randomUUID() };
    expect(verified.assertCurrent).toThrow("fork-request-conflict");
    await expect(probe(transferDeviceId)).rejects.toThrow("fork-cutoff-unavailable");
  },
);
