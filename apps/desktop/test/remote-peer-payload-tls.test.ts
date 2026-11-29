// @vitest-environment node

import { appendFileSync } from "node:fs";
import { PEER_RESPONSE_CAPABILITIES, REMOTE_CONVERSATION_EVENTS } from "@agentkib/runtime-protocol";
import { expect, it } from "vitest";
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
  const parsed = parseRemoteCatalog(catalog);
  expect(
    parsed.sessions
      .map(({ id, agent, workspace_id }) => ({ id, agent, workspace_id }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  ).toEqual(expected.sort((a, b) => a.id.localeCompare(b.id)));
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
