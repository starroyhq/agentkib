// @vitest-environment node

import { appendFileSync } from "node:fs";
import * as protocol from "@agentkib/runtime-protocol";
import { expect, it } from "vitest";
import { SESSION_AGENTS } from "../../../packages/backend/src/session-readers";
import type { ConversationEventPage } from "../../../packages/backend/src/session-events";
import { parseRemoteCatalog, parseRemoteEvents } from "../src/features/remote/remote-payload";
import { peerFixture } from "./fixtures/remote-peer-tls";

const accepts = {
  agents: SESSION_AGENTS,
  eventKinds: Object.values(protocol.REMOTE_CONVERSATION_EVENTS).map(({ kind }) => kind),
};
const payloadDeclarations = Object.hasOwn(protocol, "PEER_RESPONSE_CAPABILITIES");
const agentsPendingParserSupport = new Set(["cursor", "deepseek-harness"]);

it("carries each indexed Agent through TLS to the catalog parser", async () => {
  const f = await peerFixture();
  const existing = f.store.sessions.get(f.sessionId);
  expect(existing).not.toBeNull();
  for (const agent of SESSION_AGENTS.filter((agent) => agent !== existing?.agent)) {
    f.store.sessions.sync(f.workspaceId, agent, [
      {
        agent,
        native_ref: `fixture-${agent}`,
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
  }

  const catalog = (await f.exchange({ op: "catalog", accepts })) as {
    workspaces: unknown[];
    sessions: { id: string; agent: string; workspace_id: string }[];
  };
  expect(catalog.sessions.map(({ agent }) => agent).sort()).toEqual([...SESSION_AGENTS].sort());
  if (payloadDeclarations)
    expect(parseRemoteCatalog(catalog).sessions.map(({ id }) => id)).toEqual(
      catalog.sessions.map(({ id }) => id),
    );
  for (const session of catalog.sessions) {
    const parseSession = () => parseRemoteCatalog({ ...catalog, sessions: [session] }).sessions;
    if (!payloadDeclarations && agentsPendingParserSupport.has(session.agent))
      expect(parseSession).toThrow("REMOTE_INVALID_RESPONSE");
    else
      expect(parseSession()).toMatchObject([
        { id: session.id, agent: session.agent, workspace_id: f.workspaceId },
      ]);
  }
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
    accepts,
  })) as ConversationEventPage;
  expect(page.events.map(({ kind }) => kind).sort()).toEqual([...accepts.eventKinds].sort());
  const boundary = protocol.REMOTE_CONVERSATION_EVENTS.compactionBoundary.kind;
  expect(page.events.find(({ kind }) => kind === boundary)).toMatchObject({
    timestamp,
    compaction_trigger: "unknown",
  });
  if (payloadDeclarations)
    expect(parseRemoteEvents(page).events).toContainEqual(
      expect.objectContaining({ kind: boundary, timestamp, compaction_trigger: "unknown" }),
    );
  for (const event of page.events) {
    const parseEvent = () => parseRemoteEvents({ ...page, events: [event] }).events;
    if (!payloadDeclarations && event.kind === boundary)
      expect(parseEvent).toThrow("REMOTE_INVALID_RESPONSE");
    else expect(parseEvent()).toMatchObject([{ id: event.id, kind: event.kind }]);
  }
});
