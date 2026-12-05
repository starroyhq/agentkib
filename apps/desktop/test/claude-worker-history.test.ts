import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  claudeWorkerHistoryTurns,
  claudeWorkerUnobservedTurns,
  readClaudeWorkerEndedTurns,
} from "../../../packages/backend/src/agents/claude/claude-worker-turns";
import { ClaudeManagedReadOwner } from "../../../packages/backend/src/agents/claude/claude-managed-read";
import type { Commands } from "../../../packages/backend/src/commands";
import type { SessionReaders } from "../../../packages/backend/src/session-readers";
import type { BackendStore } from "../../../packages/backend/src/store";
import { preferNativeReceiptPairs } from "../../../packages/backend/src/orchestration/native-report-pairing";
import type { LaneEndedTurn } from "../../../packages/backend/src/orchestration-service";
import {
  conversationReadKey,
  ReadStateLedger,
} from "../../../packages/backend/src/read-state-ledger";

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
      { sessionId, type: "assistant", uuid: reply, message: { content: "Done" } },
      { sessionId, type: "system", subtype: "turn_duration", uuid: marker, timestamp: firstEnd },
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
      },
      {
        turnId: second,
        outcome: "failed",
        startedAt: "2026-01-01T10:04:00.000Z",
        endedAt: secondEnd,
      },
    ]);
    const bridgeWithoutStart = {
      turnId: randomUUID(),
      outcome: "completed",
      startedAt: null,
      endedAt: "2026-01-01T10:00:59.900Z",
    };
    expect(claudeWorkerUnobservedTurns(turns, [bridgeWithoutStart])).toMatchObject([
      { turnId: bridgeWithoutStart.turnId, startedAt: previous, pairedNativeTurn: turns[0] },
      turns[1],
    ]);
    expect(claudeWorkerUnobservedTurns(turns, [{ ...turns[1]!, endedAt: thirdEnd }])).toEqual([
      turns[0],
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("matches one native end per bridge end and reassigns the provisional pair when a receipt wins", () => {
  const at = (offset: number) => new Date(1_800_000_000_000 + offset).toISOString();
  const ended = (turnId: string, offset: number): LaneEndedTurn => ({
    turnId,
    startedAt: at(offset - 4_000),
    endedAt: at(offset),
    outcome: "completed",
    replyText: "Identical results",
  });
  const nativeA = { ...ended("claude-history:A", 20_000), taskTurnId: "prompt-A" };
  const nativeB = { ...ended("claude-history:B", 20_002), taskTurnId: "prompt-B" };
  const liveA = ended("bridge-A", 20_000);
  const rest = claudeWorkerUnobservedTurns([nativeA, nativeB], [liveA]);
  expect(liveA.pairedNativeTurn).toMatchObject({ turnId: nativeA.turnId });
  expect(rest).toEqual([nativeB]);

  const rematched = preferNativeReceiptPairs([liveA, ...rest], new Map([["prompt-A", "bridge-C"]]));
  expect(rematched).toMatchObject([
    { turnId: liveA.turnId, pairedNativeTurn: { turnId: nativeB.turnId } },
    { turnId: nativeA.turnId, taskTurnId: "prompt-A" },
  ]);
});

it("requires a settled SDK turn, its own final answer, and an unblocked Stop summary", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "agentkib-claude-sdk-stop-"));
  try {
    const file = path.join(root, "fixture.jsonl");
    const sessionId = randomUUID();
    const turnId = randomUUID();
    const answerId = randomUUID();
    const promptKey = randomUUID();
    const startedAt = "2026-01-01T10:00:00Z";
    const endedAt = "2026-01-01T10:01:00Z";
    const prompt = {
      type: "user",
      uuid: turnId,
      turnPromptId: promptKey,
      timestamp: startedAt,
      message: { role: "user", content: "Review this." },
    };
    const answer = {
      type: "assistant",
      uuid: answerId,
      parentUuid: turnId,
      message: {
        role: "assistant",
        model: "claude-opus",
        stop_reason: "end_turn",
        content: "Done",
      },
    };
    const stop = {
      type: "system",
      subtype: "stop_hook_summary",
      uuid: randomUUID(),
      parentUuid: answerId,
      timestamp: endedAt,
      hookCount: 1,
      hookErrors: [],
      hasOutput: false,
      preventedContinuation: false,
    };
    const write = (...rows: Record<string, unknown>[]) =>
      writeFileSync(
        file,
        rows.map((row) => JSON.stringify({ ...row, sessionId, entrypoint: "sdk-cli" })).join("\n") +
          "\n",
      );
    for (const marker of [
      { ...stop, preventedContinuation: true },
      { ...stop, hookErrors: ["fixture"] },
      { ...stop, parentUuid: turnId },
      { ...stop, isSidechain: true },
    ]) {
      write(prompt, answer, marker);
      expect(claudeWorkerHistoryTurns(file, sessionId, {})).toEqual([]);
    }
    write(prompt, { ...answer, parentUuid: randomUUID() }, stop);
    expect(claudeWorkerHistoryTurns(file, sessionId, {})).toEqual([]);

    write(prompt, answer, stop, {
      ...answer,
      uuid: randomUUID(),
      parentUuid: stop.uuid,
      message: { ...answer.message, stop_reason: "tool_use" },
    });
    expect(claudeWorkerHistoryTurns(file, sessionId, {})).toEqual([]);

    const boundary = randomUUID();
    const summary = randomUUID();
    write(
      prompt,
      { type: "system", subtype: "compact_boundary", uuid: boundary, parentUuid: null },
      {
        type: "user",
        isCompactSummary: true,
        uuid: summary,
        parentUuid: boundary,
        turnPromptId: promptKey,
      },
      { ...answer, parentUuid: boundary },
      stop,
    );
    expect(claudeWorkerHistoryTurns(file, sessionId, {})).toEqual([]);

    write(prompt, answer, stop);
    const unmanaged = new ClaudeManagedReadOwner(
      {} as BackendStore,
      {
        verifiedClaudeReadSource: () => ({ nativeId: sessionId, transcript: file }),
      } as SessionReaders,
      {} as Commands,
      root,
      { HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: root },
    );
    try {
      expect(await unmanaged.endedTurns(sessionId)).toEqual([]);
    } finally {
      await unmanaged.shutdown();
    }
    expect(
      readClaudeWorkerEndedTurns(root, root, sessionId, file, { activeTurnId: turnId }),
    ).toEqual([]);
    expect(readClaudeWorkerEndedTurns(root, root, sessionId, file, {})).toMatchObject([
      {
        turnId,
        historyTurnId: answerId,
        outcome: "completed",
        replyText: "Done",
        exactNativeTurn: true,
      },
    ]);
    new ReadStateLedger(root).record(conversationReadKey("claude-code", root, sessionId), {
      id: `turn:${turnId}`,
      turnId,
      itemId: answerId,
      outcome: "failed",
      completedAt: endedAt,
    });
    expect(readClaudeWorkerEndedTurns(root, root, sessionId, file, {})).toMatchObject([
      { turnId, outcome: "failed" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("does not time-pair an SDK input UUID when reassigning a different receipt", () => {
  const startedAt = "2026-01-01T10:00:00.000Z";
  const endedAt = "2026-01-01T10:01:00.000Z";
  const terminal = { startedAt, endedAt, outcome: "completed" };
  const durationTurn = { ...terminal, turnId: "claude-history:old", taskTurnId: "old-prompt" };
  const observed = { ...terminal, turnId: "observed", pairedNativeTurn: durationTurn };
  const sdk = {
    ...terminal,
    turnId: randomUUID(),
    exactNativeTurn: true as const,
    replyText: "Recovered SDK verdict",
  };
  const proven = { ...sdk, taskTurnId: sdk.turnId };
  const reassigned = preferNativeReceiptPairs(
    [observed, proven],
    new Map([["old-prompt", "different-observed"]]),
  );
  expect(reassigned).toContainEqual(proven);
  expect(reassigned.find(({ turnId }) => turnId === observed.turnId)).not.toHaveProperty(
    "pairedNativeTurn",
  );
});
