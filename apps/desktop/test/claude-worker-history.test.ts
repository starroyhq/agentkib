import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  claudeWorkerEndedTurns,
  claudeWorkerHistoryTurns,
} from "../../../packages/backend/src/agents/claude/claude-worker-turns";
import { observeReadHistory } from "../../../packages/backend/src/read-state-history";
import { ReadStateLedger } from "../../../packages/backend/src/read-state-ledger";

it("recovers bounded, confirmed parent turns and does not duplicate live completions", () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-claude-worker-history-"));
  try {
    const file = path.join(root, "fixture.jsonl");
    const sessionId = randomUUID();
    const real = randomUUID();
    const reply = randomUUID();
    const marker = randomUUID();
    const second = randomUUID();
    const previous = "2026-01-01T10:00:00Z";
    const firstEnd = "2026-01-01T10:01:00Z";
    const secondEnd = "2026-01-01T10:06:00Z";
    const thirdEnd = "2026-01-01T10:08:00Z";
    const rows = [
      { sessionId, type: "user", uuid: real, timestamp: previous, message: { content: "Work" } },
      { sessionId, type: "assistant", uuid: reply, parentUuid: real, message: { content: "Done" } },
      {
        sessionId,
        type: "system",
        subtype: "turn_duration",
        uuid: marker,
        parentUuid: reply,
        timestamp: firstEnd,
      },
      {
        sessionId,
        type: "system",
        subtype: "turn_duration",
        turn_id: second,
        durationMs: 120_000,
        timestamp: secondEnd,
        error: "fixture",
      },
      { sessionId, type: "assistant", uuid: randomUUID(), message: { content: "Still working" } },
      {
        sessionId,
        type: "system",
        subtype: "turn_duration",
        uuid: randomUUID(),
        durationMs: 1000,
        timestamp: thirdEnd,
        isSidechain: true,
      },
      {
        sessionId: randomUUID(),
        type: "system",
        subtype: "turn_duration",
        uuid: randomUUID(),
        durationMs: 1000,
        timestamp: thirdEnd,
      },
      // The last record is not a complete native record yet.
      {
        sessionId,
        type: "system",
        subtype: "turn_duration",
        uuid: randomUUID(),
        durationMs: 1000,
        timestamp: thirdEnd,
      },
    ];
    writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n"));
    const turns = claudeWorkerHistoryTurns(file, sessionId);
    expect(turns).toMatchObject([
      {
        turnId: `claude-history:${marker}`,
        outcome: "completed",
        startedAt: previous,
        endedAt: firstEnd,
        historyTurnId: reply,
        reportTurnIds: [real, `claude-reply:${reply}`],
      },
      {
        turnId: second,
        outcome: "failed",
        startedAt: "2026-01-01T10:04:00.000Z",
        endedAt: secondEnd,
      },
    ]);
    const ledger = new ReadStateLedger(root);
    const opaqueId = randomUUID();
    ledger.record("session", {
      id: `turn:${opaqueId}`,
      turnId: opaqueId,
      itemId: null,
      outcome: "ended",
      completedAt: "2026-01-01T10:00:59.900Z",
    });
    ledger.record("session", {
      id: `turn:${second}`,
      turnId: second,
      itemId: null,
      outcome: "cancelled",
      completedAt: thirdEnd,
    });
    const projected = claudeWorkerEndedTurns(ledger, "session", file, sessionId);
    expect(projected).toMatchObject([
      {
        turnId: `claude-history:${marker}`,
        historyTurnId: reply,
        reportTurnIds: [real, `claude-reply:${reply}`],
        reportNotBefore: Date.parse(firstEnd) + 45_000,
      },
      { turnId: second, outcome: "cancelled", endedAt: secondEnd },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("rejects an off-chain reply and keeps distinct native completions with ambiguous timing", () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-claude-worker-history-"));
  try {
    const sessionId = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    const firstMarker = randomUUID();
    const secondMarker = randomUUID();
    const firstReply = randomUUID();
    const detachedReply = randomUUID();
    const hookTurn = randomUUID();
    const file = path.join(root, "fixture.jsonl");
    const began = "2026-01-01T10:00:00Z";
    const end = "2026-01-01T10:00:01Z";
    const rows = [
      { type: "user", uuid: first, timestamp: began, message: { content: "Work" } },
      {
        type: "assistant",
        uuid: firstReply,
        parentUuid: first,
        message: {
          content: [
            { type: "thinking", thinking: "Fixture" },
            { type: "text", text: "Done" },
          ],
        },
      },
      {
        type: "system",
        subtype: "turn_duration",
        uuid: firstMarker,
        parentUuid: firstReply,
        timestamp: end,
      },
      { type: "user", uuid: second, timestamp: began, message: { content: "Work" } },
      { type: "assistant", uuid: detachedReply, parentUuid: first, message: { content: "Done" } },
      {
        type: "system",
        subtype: "turn_duration",
        uuid: secondMarker,
        parentUuid: detachedReply,
        timestamp: end,
      },
    ];
    // Read the bounded tail of a much larger native record.
    writeFileSync(
      file,
      JSON.stringify({ type: "api-request-blob", data: "x".repeat(4 * 1024 * 1024) }) +
        "\n" +
        rows.map((row) => JSON.stringify({ sessionId, ...row })).join("\n") +
        "\n",
    );
    const ledger = new ReadStateLedger(root);
    ledger.record("session", {
      id: `turn:${hookTurn}`,
      turnId: hookTurn,
      itemId: null,
      outcome: "ended",
      completedAt: end,
    });
    const turns = claudeWorkerEndedTurns(ledger, "session", file, sessionId);
    expect(turns.map(({ turnId }) => turnId)).toEqual([
      `claude-history:${firstMarker}`,
      `claude-history:${secondMarker}`,
    ]);
    expect(turns[0]?.reportTurnIds).toEqual([first, `claude-reply:${firstReply}:text:1`]);
    expect(turns[1]?.reportTurnIds).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps old bridge timing separate from native identities after history is positioned", () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-claude-worker-history-"));
  try {
    const sessionId = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    const firstHook = randomUUID();
    const secondHook = randomUUID();
    const firstReply = randomUUID();
    const secondReply = randomUUID();
    const firstMarker = randomUUID();
    const secondMarker = randomUUID();
    const file = path.join(root, "fixture.jsonl");
    const epoch = Date.parse("2026-01-01T10:00:00Z");
    const at = (offset: number) => new Date(epoch + offset).toISOString();
    const ledger = new ReadStateLedger(root);
    writeFileSync(file, "");
    observeReadHistory(ledger, "session", "claude-code", file);

    const rows = [
      {
        type: "user",
        uuid: first,
        timestamp: at(0),
        parentUuid: null,
        message: { content: "Work" },
      },
      { type: "assistant", uuid: firstReply, parentUuid: first, message: { content: "Done" } },
      {
        type: "system",
        subtype: "turn_duration",
        uuid: firstMarker,
        parentUuid: firstReply,
        timestamp: at(80),
      },
      {
        type: "user",
        uuid: second,
        timestamp: at(100),
        parentUuid: firstMarker,
        isMeta: true,
        origin: { kind: "plugin", name: "agentkib-bridge" },
        message: { role: "user", content: [{ type: "text", text: "Work" }] },
      },
      { type: "assistant", uuid: secondReply, parentUuid: second, message: { content: "Done" } },
      {
        type: "system",
        subtype: "turn_duration",
        uuid: secondMarker,
        parentUuid: secondReply,
        timestamp: at(180),
      },
    ];
    writeFileSync(
      file,
      rows.map((row) => JSON.stringify({ sessionId, entrypoint: "cli", ...row })).join("\n") + "\n",
    );
    for (const [turnId, start, end] of [
      [firstHook, 6, 81],
      [secondHook, 104, 181],
    ] as const) {
      ledger.record(
        "session",
        {
          id: `turn:${turnId}`,
          turnId,
          itemId: null,
          outcome: turnId === firstHook ? "ended" : "cancelled",
          completedAt: at(end),
        },
        false,
        at(start),
      );
    }
    expect(observeReadHistory(ledger, "session", "claude-code", file).changed).toBe(true);
    const projected = claudeWorkerEndedTurns(new ReadStateLedger(root), "session", file, sessionId);
    expect(projected).toMatchObject([
      {
        turnId: `claude-history:${firstMarker}`,
        reportTurnIds: [first, `claude-reply:${firstReply}`],
        reportNotBefore: epoch + 80 + 45_000,
      },
      { turnId: firstHook, outcome: "completed" },
      {
        turnId: `claude-history:${secondMarker}`,
        reportTurnIds: [second, `claude-reply:${secondReply}`],
        reportNotBefore: epoch + 180 + 45_000,
      },
      { turnId: secondHook, outcome: "cancelled" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
