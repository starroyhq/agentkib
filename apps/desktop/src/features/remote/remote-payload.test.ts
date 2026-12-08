import { describe, expect, it } from "vitest";
import { SESSION_HISTORY_LIMITS, SESSION_MESSAGE_LIMITS } from "@agentkib/runtime-protocol";
import {
  parseRemoteCatalog as parseCatalog037,
  parseRemoteEvents as parseEvents037,
} from "../../../test/fixtures/remote-payload-v0.37";
import {
  parseRemoteCatalog,
  parseRemoteCatalogResponse,
  parseRemoteEvents,
  parseRemoteReadState,
} from "./remote-payload";

const workspace = { id: "w", name: "Demo", path: "/projects/demo" };
const session = {
  id: "s",
  workspace_id: "w",
  agent: "codex",
  archived: false,
  sidechain: false,
  availability: "readable",
};
const event = {
  id: "event",
  kind: "user-message",
  attachment_count: 0,
  truncated: false,
};
const catalogVersion = "ab".repeat(32);
describe("remote payload validation", () => {
  it("parses flat directories with and without a supported version", () => {
    const directory = { workspaces: [workspace], sessions: [session] };
    expect(parseRemoteCatalogResponse(directory)).toEqual(parseRemoteCatalog(directory));
    expect(parseRemoteCatalogResponse({ ...directory, catalogVersion })).toMatchObject({
      catalogVersion,
    });
    expect(parseRemoteCatalogResponse({ ...directory, catalogVersion: "wrong" })).not.toMatchObject(
      { catalogVersion: "wrong" },
    );
  });

  it("parses a valid unchanged response", () => {
    const response = { notModified: true, catalogVersion };
    expect(parseRemoteCatalogResponse(response)).toEqual(response);
  });

  it("drops pinning fields supplied by a paired host", () => {
    const directory = {
      workspaces: [workspace],
      sessions: [
        session,
        { ...session, id: "pinned-only", pinned: true },
        { ...session, id: "unavailable", pinningAvailable: false },
        { ...session, id: "available", pinned: false, pinningAvailable: true },
        { ...session, id: "malformed", pinned: "yes", pinningAvailable: 1 },
      ],
    };
    const parsed = parseRemoteCatalog(directory).sessions;
    expect(parsed.map(({ id }) => id)).toEqual(directory.sessions.map(({ id }) => id));
    for (const row of parsed) {
      expect(row).not.toHaveProperty("pinned");
      expect(row).not.toHaveProperty("pinningAvailable");
    }
  });

  it.each([
    { notModified: true },
    { notModified: true, catalogVersion: "wrong" },
    { notModified: true, catalogVersion, workspaces: [], sessions: [] },
    { notModified: false, catalogVersion, workspaces: [], sessions: [] },
  ])("rejects malformed unchanged responses %j", (response) => {
    expect(() => parseRemoteCatalogResponse(response)).toThrow("REMOTE_INVALID_RESPONSE");
  });

  it("keeps valid git worktree facts and drops malformed ones without rejecting the catalog", () => {
    const checkout = {
      repository_group_id: "repo",
      kind: "worktree",
      primary_path: "/work/app",
      name: "h1a",
      branch: null,
      status: "present",
    };
    const worktree = {
      repository_group_id: "repo",
      name: "h1a",
      path: "/w/h1a",
      branch: "b",
      status: "deleted",
    };
    const result = parseRemoteCatalog({
      workspaces: [
        { ...workspace, checkout },
        { ...workspace, id: "x", checkout: { ...checkout, kind: "fork" } },
      ],
      sessions: [
        { ...session, worktree },
        { ...session, id: "s2", worktree: { ...worktree, status: "lost" } },
        { ...session, id: "s3", worktree: null },
      ],
    });
    expect(result.workspaces.map((item) => item.checkout)).toEqual([checkout, undefined]);
    expect(result.sessions.map((item) => item.worktree)).toEqual([worktree, undefined, undefined]);
  });
  it("keeps Project Agent and Worker roles and drops malformed ones without the session", () => {
    const lead = { role: "lead", workers: 2, paused: false };
    const worker = { role: "worker", leadId: "s", name: "api" };
    const result = parseRemoteCatalog({
      workspaces: [workspace],
      sessions: [
        { ...session, agent: "claude-code", orchestration: lead },
        { ...session, id: "s2", orchestration: worker },
        { ...session, id: "s3", orchestration: { role: "manager" } },
        { ...session, id: "s4", orchestration: { ...worker, extra: "dropped" } },
      ],
    });
    expect(result.sessions.map((item) => item.orchestration)).toEqual([
      lead,
      worker,
      undefined,
      worker,
    ]);
  });
  it.each([
    "not-a-date",
    "",
    "2026-02-30T12:00:00Z",
    "2026-09-08T25:00:00Z",
    "2026-09-08",
    "2026-09-08T12:00:00",
    "999999-01-01T00:00:00Z",
    123,
    {},
  ])("discards rows with malformed timestamps on any date field: %s", (value) => {
    for (const field of ["created_at", "updated_at"]) {
      const parsed = parseRemoteCatalog({
        workspaces: [workspace],
        sessions: [{ ...session, id: "malformed", [field]: value }, session],
      });
      expect(parsed.sessions.map((item) => item.id)).toEqual([session.id]);
    }
    for (const field of ["last_active_at", "last_scanned_at"]) {
      const parsed = parseRemoteCatalog({
        workspaces: [{ ...workspace, id: "malformed", [field]: value }, workspace],
        sessions: [session, { ...session, id: "orphan", workspace_id: "malformed" }],
      });
      expect(parsed.workspaces.map((item) => item.id)).toEqual([workspace.id]);
      expect(parsed.sessions.map((item) => item.id)).toEqual([session.id]);
    }
    const parsed = parseRemoteEvents({
      events: [{ ...event, id: "malformed", timestamp: value }, event],
      warnings: [],
    });
    expect(parsed.events.map((item) => item.id)).toEqual([event.id]);
  });
  it.each([
    undefined,
    null,
    "2026-09-08T09:52:47Z",
    "2026-09-08T17:52:47.123456789+08:00",
    "2024-02-29T00:00:00-05:30",
  ])("preserves valid and nullable remote timestamps: %s", (value) => {
    const result = parseRemoteCatalog({
      workspaces: [{ ...workspace, last_active_at: value, last_scanned_at: value }],
      sessions: [{ ...session, created_at: value, updated_at: value }],
    });
    expect(result.sessions[0].created_at).toBe(value ?? undefined);
    expect(result.sessions[0].updated_at).toBe(value ?? undefined);
    expect(result.workspaces[0].last_active_at).toBe(value ?? undefined);
    expect(result.workspaces[0].last_scanned_at).toBe(value ?? undefined);
    const event = parseRemoteEvents({
      events: [
        { id: "e", kind: "user-message", timestamp: value, attachment_count: 0, truncated: false },
      ],
      warnings: [],
    }).events[0];
    expect(event.timestamp).toBe(value ?? undefined);
    if (event.timestamp)
      expect(() =>
        new Intl.DateTimeFormat("en-US").format(new Date(event.timestamp!)),
      ).not.toThrow();
  });
  it("accepts all ten current history providers and omits a future Agent", () => {
    const agents = [
      "codex",
      "claude-code",
      "antigravity",
      "opencode",
      "open-claw",
      "hermes",
      "grok-build",
      "cursor",
      "deepseek-harness",
      "devin",
    ];
    const result = parseRemoteCatalog({
      workspaces: [workspace],
      sessions: [
        ...agents.map((agent) => ({ ...session, id: agent, agent })),
        { ...session, id: "future", agent: "future-agent" },
      ],
    });
    expect(result.sessions).toHaveLength(10);
    expect(result.sessions.map((item) => item.agent)).toEqual(agents);
  });
  it("preserves whitelisted turn metadata and degrades old or unknown phases", () => {
    const event = {
      id: "e",
      kind: "agent-message",
      content: "unchanged",
      attachment_count: 0,
      truncated: false,
    };
    for (const phase of ["commentary", "final_answer", "future-phase", undefined, null, {}]) {
      const parsed = parseRemoteEvents({
        events: [
          { ...event, turn_id: "turn", message_phase: phase, remote: { host_id: "forged" } },
        ],
        warnings: [],
      }).events[0];
      expect(parsed.turn_id).toBe("turn");
      expect(parsed.message_phase).toBe(
        phase === "commentary" || phase === "final_answer" ? phase : undefined,
      );
      expect(parsed.content).toBe("unchanged");
      expect(parsed).not.toHaveProperty("remote");
    }
    expect(parseRemoteEvents({ events: [event], warnings: [] }).events[0].turn_id).toBeUndefined();
    expect(
      parseRemoteEvents({ events: [{ ...event, turn_id: "t".repeat(257) }], warnings: [] }).events,
    ).toEqual([]);
  });
  it("accepts OpenCode and removes self-referential source relationships", () => {
    const result = parseRemoteCatalog({
      workspaces: [workspace],
      sessions: [
        { ...session, agent: "opencode", spawned_by_session_id: "s", forked_from_session_id: "s" },
      ],
    });
    expect(result.sessions[0]).toMatchObject({ agent: "opencode", origin: "unknown" });
    expect(result.sessions[0].spawned_by_session_id).toBeUndefined();
    expect(result.sessions[0].forked_from_session_id).toBeUndefined();
  });
  it("keeps remote terminal facts and strips unrecognized detail", () => {
    const event = {
      kind: "agent-message",
      turn_id: "turn",
      attachment_count: 0,
      truncated: false,
    };
    const { events } = parseRemoteEvents({
      events: [
        {
          ...event,
          id: "terminal",
          turn_meta: { outcome: "failed", duration_ms: 320, private: "ignored" },
          cli_output: true,
        },
        {
          ...event,
          id: "legacy",
          turn_meta: { outcome: "future-status", duration_ms: -1 },
          cli_output: "true",
        },
      ],
      warnings: [],
    });
    expect(events[0].turn_meta).toEqual({ outcome: "failed", duration_ms: 320 });
    expect(events[0].cli_output).toBe(true);
    expect(events[1].turn_meta?.outcome).toBeUndefined();
    expect(events[1].turn_meta?.duration_ms).toBeUndefined();
    expect(events[1].cli_output).toBeUndefined();
  });
  it("preserves read-only questionnaire history and drops malformed questionnaire details", () => {
    const event = { kind: "tool-summary", attachment_count: 0, truncated: false };
    const questions = [
      {
        id: "1",
        question: "Which option?",
        options: [{ label: "A", preview: "Preview A" }],
        multiSelect: false,
        answer: { selected: ["A"], preview: "Preview A", notes: "Put A first." },
      },
      {
        id: "2",
        question: "Any extra notes?",
        options: [],
        multiSelect: false,
        answer: { selected: [], custom: "Include the demo." },
      },
    ];
    const questionnaire = { status: "answered", questions };
    const { events } = parseRemoteEvents({
      events: [
        { ...event, id: "known", questionnaire: { ...questionnaire, supported: true } },
        { ...event, id: "invalid", questionnaire: { ...questionnaire, questions: {} } },
      ],
      warnings: [],
    });
    expect(events[0].questionnaire).toEqual(questionnaire);
    expect(events[1].questionnaire).toBeUndefined();
  });
  it("normalizes legacy nullable fields and strips remote-provided provenance", () => {
    const result = parseRemoteCatalog({
      workspaces: [{ ...workspace, remote: { host_id: "forged" } }],
      sessions: [{ ...session, title: null }],
    });
    expect(result.sessions[0].title).toBeUndefined();
    expect(result.workspaces[0].remote).toBeUndefined();
    expect(result.workspaces[0].sources).toEqual([]);
    expect(result.sessions[0].origin).toBe("unknown");
    expect(result.sessions[0].spawned_by_session_id).toBeUndefined();
    expect(result.sessions[0].forked_from_session_id).toBeUndefined();
  });
  it("preserves independent provenance and tolerates future origin values", () => {
    const result = parseRemoteCatalog({
      workspaces: [workspace],
      sessions: [
        {
          ...session,
          origin: "auxiliary",
          spawned_by_session_id: "parent",
          forked_from_session_id: "fork",
        },
        { ...session, id: "future", origin: "future-source", forked_from_session_id: null },
        { ...session, id: "execution", origin: "execution" },
      ],
    });
    expect(result.sessions[0]).toMatchObject({
      origin: "auxiliary",
      spawned_by_session_id: "parent",
      forked_from_session_id: "fork",
    });
    expect(result.sessions[1].origin).toBe("unknown");
    expect(result.sessions[1].forked_from_session_id).toBeUndefined();
    expect(result.sessions[2].origin).toBe("execution");
  });
  it.each([
    { workspaces: null, sessions: [] },
    { workspaces: [workspace], sessions: null },
    { workspaces: [workspace, workspace], sessions: [] },
    { workspaces: [workspace], sessions: [session, session] },
  ])("rejects invalid directory envelopes and ambiguous IDs", (input) => {
    expect(() => parseRemoteCatalog(input)).toThrow("REMOTE_INVALID_RESPONSE");
  });

  it("drops invalid session rows and orphans while preserving unrelated rows", () => {
    const result = parseRemoteCatalog({
      workspaces: [null, workspace, { ...workspace, id: "bad-workspace", path: false }],
      sessions: [
        { ...session, id: {} },
        { ...session, id: "orphan", workspace_id: "bad-workspace" },
        { ...session, id: "unknown-workspace", workspace_id: "unknown" },
        { ...session, id: "origin", origin: {} },
        { ...session, id: "spawn", spawned_by_session_id: "" },
        { ...session, id: "fork", forked_from_session_id: {} },
        session,
      ],
    });
    expect(result.workspaces.map((item) => item.id)).toEqual([workspace.id]);
    expect(result.sessions.map((item) => item.id)).toEqual([session.id]);
  });

  it("keeps compaction boundaries and skips unknown or malformed event rows", () => {
    const parsed = parseRemoteEvents({
      events: [
        event,
        { ...event, id: "future", kind: "future-event" },
        { ...event, id: "bad-content", content: {} },
        {
          ...event,
          id: "boundary",
          kind: "compaction-boundary",
          compaction_trigger: "manual",
          timestamp: "2026-09-08T09:52:47Z",
        },
        {
          ...event,
          id: "unknown-trigger",
          kind: "compaction-boundary",
          compaction_trigger: "future-trigger",
        },
      ],
      next_cursor: "older",
      warnings: ["fixture-warning"],
    });
    expect(parsed.events.map(({ id }) => id)).toEqual([event.id, "boundary", "unknown-trigger"]);
    expect(parsed.events[1]).toMatchObject({
      kind: "compaction-boundary",
      compaction_trigger: "manual",
      timestamp: "2026-09-08T09:52:47Z",
    });
    expect(parsed.events[2].compaction_trigger).toBeUndefined();
    expect(parsed.next_cursor).toBe("older");
    expect(parsed.warnings).toEqual(["fixture-warning"]);
  });

  it("checks limits on the input before discarding malformed rows", () => {
    const excessive = Array.from({ length: 20_001 }, () => null);
    expect(() => parseRemoteCatalog({ workspaces: excessive, sessions: [] })).toThrow(
      "REMOTE_INVALID_RESPONSE",
    );
    expect(() => parseRemoteCatalog({ workspaces: [workspace], sessions: excessive })).toThrow(
      "REMOTE_INVALID_RESPONSE",
    );
    expect(() =>
      parseRemoteEvents({ events: Array.from({ length: 101 }, () => null), warnings: [] }),
    ).toThrow("REMOTE_INVALID_RESPONSE");
  });

  it("rejects bad history envelopes and duplicate events", () => {
    for (const input of [
      { events: null, warnings: [] },
      { events: [], warnings: [null] },
      { events: [], warnings: [], next_cursor: false },
      { events: [event, event], warnings: [] },
    ])
      expect(() => parseRemoteEvents(input)).toThrow("REMOTE_INVALID_RESPONSE");
    expect(
      parseRemoteEvents({ events: [], warnings: [], next_cursor: null }).next_cursor,
    ).toBeUndefined();
  });
});

describe("remote display budgets", () => {
  const encoder = new TextEncoder();

  it("clips a large message on a UTF-8 boundary and marks it truncated", () => {
    const { bytes: messageBytes } = SESSION_MESSAGE_LIMITS;
    const [large] = parseRemoteEvents({
      events: [{ ...event, content: "a".repeat(3 * 1024 * 1024) }],
      warnings: [],
    }).events;
    expect(encoder.encode(large.content).byteLength).toBe(messageBytes);
    expect(large.truncated).toBe(true);

    const prefix = "a".repeat(messageBytes - 1);
    const { events } = parseRemoteEvents({
      events: [
        { ...event, id: "unicode", content: prefix + "🙂" },
        { ...event, id: "host-truncated", content: "short", truncated: true },
      ],
      warnings: [],
    });
    expect(events[0].content).toBe(prefix);
    expect(events[0].truncated).toBe(true);
    expect(events[1].truncated).toBe(true);
  });

  it("rejects a full history page whose retained messages exceed the byte budget", () => {
    const content = "a".repeat(39 * 1024);
    expect(() =>
      parseRemoteEvents({
        events: Array.from({ length: 100 }, (_, id) => ({ ...event, id: `event-${id}`, content })),
        warnings: [],
      }),
    ).toThrow("REMOTE_INVALID_RESPONSE");
  });

  function fullHistoryPage(extraBytes = 0) {
    const { bytes: messageBytes } = SESSION_MESSAGE_LIMITS;
    const { pageBytes } = SESSION_HISTORY_LIMITS;
    const count = Math.ceil(pageBytes / messageBytes);
    return {
      events: [
        ...Array.from({ length: count }, (_, id) => ({
          ...event,
          id: `event-${id}`,
          content: "a".repeat(Math.min(messageBytes, pageBytes - id * messageBytes)),
        })),
        {
          ...event,
          id: "tool-row",
          kind: "tool-summary",
          tool_name: "tool",
          tool_status: "completed",
          content: "x".repeat(extraBytes),
        },
      ],
      warnings: ["TRANSCRIPT_DAMAGED_LINES"],
      next_cursor: "older-page",
    };
  }

  it("accepts a full Hermes-shaped page with tool labels and a warning", () => {
    const page = fullHistoryPage();
    const result = parseRemoteEvents(page);
    expect(result.events).toHaveLength(page.events.length);
    expect(result.events.at(-1)).toMatchObject({
      id: "tool-row",
      kind: "tool-summary",
      tool_name: "tool",
      tool_status: "completed",
    });
    expect(result.events.every((item) => !item.truncated)).toBe(true);
    expect(result.warnings).toEqual(page.warnings);
    expect(result.next_cursor).toBe(page.next_cursor);
  });

  it("rejects a full Hermes-shaped page with one more byte of content", () => {
    expect(() => parseRemoteEvents(fullHistoryPage(1))).toThrow("REMOTE_INVALID_RESPONSE");
  });

  it("keeps a message at the send limit intact on the receiving peer", () => {
    const prefix = "界".repeat(Math.floor(SESSION_MESSAGE_LIMITS.bytes / 3));
    const content = prefix + "a".repeat(SESSION_MESSAGE_LIMITS.bytes % 3);
    const { events } = parseRemoteEvents({ events: [{ ...event, content }], warnings: [] });
    expect(events[0]).toMatchObject({ content, truncated: false });
  });

  it("counts structured questionnaire text against the history budget", () => {
    const questionnaire = {
      status: "answered",
      questions: [
        {
          id: "choice",
          question: "Choose an option",
          multiSelect: false,
          options: Array.from({ length: 20 }, (_, index) => ({
            label: `Option ${index}`,
            preview: "界".repeat(8000),
          })),
        },
      ],
    };
    expect(() =>
      parseRemoteEvents({
        events: Array.from({ length: 5 }, (_, id) => ({
          ...event,
          id: `question-${id}`,
          kind: "tool-summary",
          questionnaire,
        })),
        warnings: [],
      }),
    ).toThrow("REMOTE_INVALID_RESPONSE");
  });

  it("accepts a 20,000-session catalog with ordinary 150-byte titles", () => {
    const title = "a".repeat(150);
    const result = parseRemoteCatalog({
      workspaces: [workspace],
      sessions: Array.from({ length: 20_000 }, (_, id) => ({
        ...session,
        id: `session-${id}`,
        title,
      })),
    });
    expect(result.sessions).toHaveLength(20_000);
    expect(result.sessions.every((row) => row.title === title)).toBe(true);
  });

  it("removes controls from display names while preserving ordinary Unicode and layout", () => {
    const result = parseRemoteCatalog({
      workspaces: [{ ...workspace, name: "工\u0000作\u0085区" }],
      sessions: [
        {
          ...session,
          title: "中文\u202e・سلام\u2069\n",
          git_branch: "feature\u007f/demo",
          worktree: {
            repository_group_id: "repo",
            name: "Work\u2066tree",
            path: "/work/demo",
            branch: null,
            status: "present",
          },
        },
      ],
    });
    expect(result.workspaces[0].name).toBe("工作区");
    expect(result.sessions[0]).toMatchObject({
      title: "中文・سلام",
      git_branch: "feature/demo",
      worktree: { name: "Worktree" },
    });
    const { events } = parseRemoteEvents({
      events: [
        {
          ...event,
          content: "\u202eس\u061c\u202c\r\n\t\u2067עברית\u200f\u2069\u200e\u000b",
          tool_name: "Read\u200f",
        },
      ],
      warnings: [],
    });
    expect(events[0]).toMatchObject({
      content: "س\u061c\r\n\tעברית\u200f\u200e\u000b",
      tool_name: "Read",
      truncated: false,
    });
  });

  it("bounds display strings and keeps only the first sixteen warnings", () => {
    const value = "界".repeat(5000);
    const { sessions } = parseRemoteCatalog({
      workspaces: [workspace],
      sessions: [{ ...session, title: value, git_branch: value }],
    });
    const { events, warnings } = parseRemoteEvents({
      events: [{ ...event, tool_name: value, tool_status: value }],
      warnings: [value, ...Array.from({ length: 16 }, (_, id) => `warning-${id}`)],
    });
    for (const label of [
      sessions[0].title!,
      sessions[0].git_branch!,
      events[0].tool_name!,
      events[0].tool_status!,
    ]) {
      expect(encoder.encode(label).byteLength).toBeLessThanOrEqual(512);
      expect(label.endsWith("…")).toBe(true);
    }
    expect(warnings).toHaveLength(16);
    expect(warnings[15]).toBe("warning-14");
    expect(encoder.encode(warnings[0]).byteLength).toBeLessThanOrEqual(4096);
    expect(warnings[0].endsWith("…")).toBe(true);
  });

  it("retains one instance of repeated or equivalent sanitized warnings", () => {
    const code = "UNKNOWN_FUTURE_CODE";
    const { warnings } = parseRemoteEvents({
      events: [],
      warnings: Array.from({ length: 16 }, (_, index) => (index === 0 ? `\u202e${code}` : code)),
    });
    expect(warnings).toEqual([code]);
  });

  it("drops a questionnaire when cleaning option labels would change its answer keys", () => {
    const { events } = parseRemoteEvents({
      events: [
        {
          ...event,
          kind: "tool-summary",
          questionnaire: {
            status: "answered",
            questions: [
              {
                id: "choice",
                question: "Choose an option",
                multiSelect: false,
                options: [{ label: "A" }, { label: "A\u202e" }],
                answer: { selected: ["A\u202e"] },
              },
            ],
          },
        },
      ],
      warnings: [],
    });
    expect(events).toHaveLength(1);
    expect(events[0].questionnaire).toBeUndefined();
  });

  it("drops invalid identities and paths without reusing another row's identity", () => {
    const id = "i".repeat(256);
    const result = parseRemoteCatalog({
      workspaces: [workspace, { ...workspace, id: "bad-path", path: "/projects/invalid\npath" }],
      sessions: [
        { ...session, id },
        { ...session, id: `${id}x` },
        { ...session, id: `\u2066${id.slice(1)}` },
        { ...session, id: "bad-path-session", workspace_id: "bad-path" },
        {
          ...session,
          id: "bad-group",
          worktree: {
            repository_group_id: `${id}x`,
            name: "Worktree",
            path: "/work/demo",
            branch: null,
            status: "present",
          },
        },
      ],
    });
    expect(result.sessions.map((row) => row.id)).toEqual([id, "bad-group"]);
    expect(result.sessions[1].worktree).toBeUndefined();
    expect(
      parseRemoteEvents({ events: [{ ...event, id: `${id}x` }, event], warnings: [] }).events,
    ).toHaveLength(1);
  });

  it("keeps cursors and read-state versions as opaque values with their own bounds", () => {
    const cursor = "p".repeat(1024);
    expect(parseRemoteEvents({ events: [], warnings: [], next_cursor: cursor }).next_cursor).toBe(
      cursor,
    );
    for (const next_cursor of [`${cursor}x`, "cursor\u0000next"]) {
      expect(() => parseRemoteEvents({ events: [], warnings: [], next_cursor })).toThrow(
        "REMOTE_INVALID_RESPONSE",
      );
    }
    const version = "r".repeat(4096);
    expect(
      parseRemoteReadState({
        readState: {
          source: "agentkib",
          status: "read",
          freshness: "current",
          version,
          manualVersion: version,
          firstUnread: null,
          latestResult: null,
        },
      }).readState,
    ).toMatchObject({ version, manualVersion: version });
  });

  it("preserves the projection of normal 0.37 catalog and history responses", () => {
    const catalog = {
      workspaces: [{ ...workspace, last_active_at: "2026-09-08T09:52:47Z" }],
      sessions: [{ ...session, title: "修复分页", git_branch: "feature/history" }],
    };
    const page = {
      events: [{ ...event, content: "First line\n\tsecond line", turn_id: "turn-1" }],
      warnings: ["TRANSCRIPT_DAMAGED_LINES"],
      next_cursor: "next-page",
    };
    expect(parseRemoteCatalog(catalog)).toEqual(parseCatalog037(catalog));
    expect(parseRemoteEvents(page)).toEqual(parseEvents037(page));
  });
});
