// @vitest-environment node

import { appendFileSync } from "node:fs";
import {
  PEER_RESPONSE_CAPABILITIES,
  REMOTE_CONVERSATION_CLAUDE_UPDATES,
  REMOTE_CONVERSATION_EVENTS,
} from "@agentkib/runtime-protocol";
import { expect, it, vi } from "vitest";
import { SESSION_AGENTS } from "../../../packages/backend/src/session-readers";
import type { ConversationEventPage } from "../../../packages/backend/src/session-events";
import { parseRemoteCatalog, parseRemoteEvents } from "../src/features/remote/remote-payload";
import { peerFixture } from "./fixtures/remote-peer-tls";

it("carries each indexed Agent through TLS to the catalog parser", async () => {
  const f = await peerFixture();
  const existing = f.store.sessions.get(f.sessionId);
  if (!existing) throw new Error("Missing synthetic session");
  const expected = [{ id: f.sessionId, agent: existing.agent, workspace_id: f.workspaceId }];
  for (const agent of SESSION_AGENTS.filter((agent) => agent !== existing.agent)) {
    const nativeRef = `fixture-${agent}`;
    f.store.sessions.sync(f.workspaceId, agent, [
      {
        agent,
        native_ref: nativeRef,
        title: `Fixture ${agent}`,
        created_at: null,
        updated_at: null,
        message_count: null,
        git_branch: null,
        archived: false,
        sidechain: false,
        origin: "interactive",
        availability: "metadata-only",
      },
    ]);
    expected.push({
      id: f.store.sessions.id(agent, nativeRef),
      agent,
      workspace_id: f.workspaceId,
    });
  }

  const catalog = await f.exchange({ op: "catalog", accepts: PEER_RESPONSE_CAPABILITIES });
  const rows = (catalog as { sessions: unknown[] }).sessions;
  for (const row of rows) {
    expect(row).not.toHaveProperty("pinned");
    expect(row).not.toHaveProperty("pinningAvailable");
  }
  const parsed = parseRemoteCatalog(catalog);
  expect(
    parsed.sessions
      .map(({ id, agent, workspace_id }) => ({ id, agent, workspace_id }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  ).toEqual(expected.sort((a, b) => a.id.localeCompare(b.id)));
});

it("keeps both verified alias fields through TLS without replacing the peer session ID", async () => {
  const f = await peerFixture();
  const read = f.index.read.bind(f.index);
  vi.spyOn(f.index, "read").mockImplementation(async (...args) =>
    (await read(...args)).map((row) =>
      row.id === f.sessionId
        ? {
            ...row,
            indexedSessionId: "legacy",
            indexedSessionIds: ["another-legacy", f.sessionId],
          }
        : row,
    ),
  );

  const catalog = await f.exchange({ op: "catalog", accepts: PEER_RESPONSE_CAPABILITIES });
  expect(parseRemoteCatalog(catalog).sessions).toMatchObject([
    { id: f.sessionId, indexedSessionId: "legacy", indexedSessionIds: ["another-legacy"] },
  ]);
});

it("carries all conversation event kinds from native history through TLS to the history parser", async () => {
  const f = await peerFixture();
  const { transcript } = await f.readers.resolve(f.sessionId);
  if (!transcript) throw new Error("Missing synthetic history");
  const timestamp = "2026-10-19T11:00:00Z";
  appendFileSync(
    transcript,
    [
      {
        type: "response_item",
        payload: { type: "function_call", name: "read", call_id: "fixture-call" },
      },
      {
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "fixture-call",
          output: "Fixture result",
        },
      },
      { type: "event_msg", payload: { type: "context_compacted" } },
      { type: "event_msg", payload: { type: "agent_message", message: "Fixture reply" } },
    ]
      .map((row) => JSON.stringify({ ...row, timestamp }))
      .join("\n") + "\n",
  );

  const page = (await f.exchange({
    op: "events",
    session_id: f.sessionId,
    cursor: null,
    limit: 50,
    accepts: PEER_RESPONSE_CAPABILITIES,
  })) as ConversationEventPage;
  const parsed = parseRemoteEvents(page);
  expect(parsed.events.map(({ kind }) => kind).sort()).toEqual(
    [...PEER_RESPONSE_CAPABILITIES.eventKinds].sort(),
  );
  expect(parsed.events.map(({ id, kind }) => ({ id, kind }))).toEqual(
    page.events.map(({ id, kind }) => ({ id, kind })),
  );
  expect(parsed.events).toContainEqual(
    expect.objectContaining({
      kind: REMOTE_CONVERSATION_EVENTS.compactionBoundary.kind,
      timestamp,
      compaction_trigger: "unknown",
    }),
  );
});

it("carries a Claude summary through TLS only for a controller declaring support", async () => {
  const f = await peerFixture();
  const { events } = await f.readers.events({ sessionId: f.sessionId, limit: 50 });
  const summary = {
    ...events[0]!,
    kind: "agent-message",
    id: "fixture-summary",
    message_phase: "commentary",
    claude_update_summary: true,
    content: "Visible Claude update",
  } as const;
  vi.spyOn(f.readers, "events").mockResolvedValue({
    events: [summary, ...events],
    next_cursor: "older",
    warnings: [],
  });
  const request = { op: "events", session_id: f.sessionId, cursor: null, limit: 50 };
  expect(await f.exchange({ ...request, accepts: PEER_RESPONSE_CAPABILITIES })).toEqual({
    events,
    next_cursor: "older",
    warnings: [],
  });
  const capable = await f.exchange({
    ...request,
    accepts: {
      ...PEER_RESPONSE_CAPABILITIES,
      eventKinds: [
        ...PEER_RESPONSE_CAPABILITIES.eventKinds,
        REMOTE_CONVERSATION_CLAUDE_UPDATES.peerEventCapability,
      ],
    },
  });
  expect(parseRemoteEvents(capable).events[0]).toMatchObject({
    id: summary.id,
    claude_update_summary: true,
    content: summary.content,
  });
});
