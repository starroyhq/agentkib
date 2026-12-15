// @vitest-environment node
import { AntigravityWriter } from "../../../packages/backend/src/agents/antigravity/antigravity-writer";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Commands } from "../../../packages/backend/src/commands";
import { SessionReaders } from "../../../packages/backend/src/session-readers";
import type { SessionStore } from "../../../packages/backend/src/session-store";
import type { AntigravityLocalRecord } from "../../../packages/backend/src/agents/antigravity/antigravity-local-store";
import type { ConversationEventPage } from "../../../packages/backend/src/session-events";
import {
  AntigravityHistory,
  antigravityLocalRef,
} from "../../../packages/backend/src/agents/antigravity/antigravity-history";

const sources = vi.hoisted(() => ({
  acp: {
    list: vi.fn(),
    close: vi.fn(),
    controlExecutable: vi.fn(),
    readHandoff: vi.fn(),
    readDocument: vi.fn(),
    readEvents: vi.fn(),
  },
  local: {
    list: vi.fn(),
    defaultCliIdentity: vi.fn(),
    listDefaultCli: vi.fn(),
    events: vi.fn(),
    trajectoryVersion: vi.fn(),
  },
  runtime: { list: vi.fn(), available: vi.fn(), events: vi.fn(), construct: vi.fn() },
}));
vi.mock("../../../packages/backend/src/agents/antigravity/antigravity-sessions", () => ({
  AntigravityLocalHistoryRequired: class extends Error {},
  AntigravitySessions: class {
    list = sources.acp.list;
    close = sources.acp.close;
    controlExecutable = sources.acp.controlExecutable;
    readHandoff = sources.acp.readHandoff;
    readDocument = sources.acp.readDocument;
    readEvents = sources.acp.readEvents;
  },
}));
vi.mock(
  import("../../../packages/backend/src/agents/antigravity/antigravity-local-store"),
  async (original) => ({
    ...(await original()),
    AntigravityLocalStore: class {
      list = sources.local.list;
      defaultCliIdentity = sources.local.defaultCliIdentity;
      listDefaultCli = sources.local.listDefaultCli;
      events = sources.local.events;
      trajectoryVersion = sources.local.trajectoryVersion;
      defaultCliTrajectoryVersion = sources.local.trajectoryVersion;
      defaultCliTrajectoryFor = () => undefined;
    },
  }),
);
vi.mock("../../../packages/backend/src/agents/antigravity/antigravity-local-runtime", () => ({
  AntigravityLocalRuntime: class {
    constructor() {
      sources.runtime.construct();
    }
    list = sources.runtime.list;
    available = sources.runtime.available;
    events = sources.runtime.events;
  },
}));
const ID = "12345678-1234-1234-1234-123456789abc";
const OTHER_ID = "12345678-1234-1234-1234-123456789abd";
const workspace = "/synthetic/antigravity/workspace";
const otherWorkspace = "/synthetic/antigravity/other-workspace";
const acpOptIn = { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "1" };
const acpOff = { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: "0" };
const enabledPolicy = { providerPolicy: { launchRevision: () => 0 } };
const record = (
  surface: "app" | "ide",
  id = ID,
  directory = workspace,
): AntigravityLocalRecord => ({
  surface,
  id,
  workspace: directory,
  title: `${surface} title`,
  created_at: null,
  updated_at: "2026-11-10T00:00:00Z",
  message_count: null,
  availability: "readable",
});
const page = (content: string): ConversationEventPage => ({
  events: [
    {
      id: content,
      kind: "agent-message",
      timestamp: null,
      content,
      tool_name: null,
      tool_status: null,
      duration_ms: null,
      attachment_count: 0,
      truncated: false,
    },
  ],
  next_cursor: null,
  warnings: [],
});
function localRecords(records: AntigravityLocalRecord[]) {
  sources.local.list.mockImplementation((directory?: string) => ({
    records: records.filter((value) => directory === undefined || value.workspace === directory),
    incomplete: false,
  }));
}
beforeEach(() => {
  vi.spyOn(AntigravityWriter.prototype, "refusal").mockResolvedValue(null);
  for (const group of Object.values(sources))
    for (const mock of Object.values(group)) mock.mockReset();
  sources.acp.list.mockResolvedValue({ sessions: [], incomplete: false });
  sources.local.defaultCliIdentity.mockReturnValue(null);
  sources.local.listDefaultCli.mockReturnValue({ records: [], issues: [] });
  sources.local.trajectoryVersion.mockReturnValue({ appIde: null });
  localRecords([]);
  sources.runtime.available.mockReturnValue(false);
  sources.runtime.list.mockResolvedValue([]);
  sources.runtime.events.mockResolvedValue(null);
  sources.local.events.mockReturnValue(page("offline preview"));
});

describe("Antigravity read-only history aggregation", () => {
  it.each([
    "prefixed app",
    "prefixed ide",
    "unprefixed App with protobuf",
    "App hint missing",
  ] as const)("resolves and reads %s without touching ACP", async (kind) => {
    const surface = kind === "prefixed ide" ? "ide" : "app";
    const ref = kind === "unprefixed App with protobuf" ? ID : antigravityLocalRef(surface, ID);
    if (ref === ID) sources.local.trajectoryVersion.mockReturnValue({ appIde: "fixture-pb" });
    localRecords([record(surface)]);
    const writer = vi.spyOn(AntigravityWriter.prototype, "refusal");
    sources.acp.readEvents.mockResolvedValue(page("ACP body"));
    const store = {
      get: () => ({ agent: "antigravity", workspace_id: "workspace" }),
      id: (_agent: string, nativeRef: string) => nativeRef,
      workspacePath: () => workspace,
      identitySalt: () => "fixture",
      nativeRefHint: () => (kind === "App hint missing" ? undefined : ref),
    } as unknown as SessionStore;
    const readers = new SessionReaders(
      store,
      new Commands(),
      acpOptIn,
      { profiles: () => [] },
      undefined,
      undefined,
      { dataDir: workspace, ...enabledPolicy.providerPolicy },
    );
    const history = new AntigravityHistory(acpOptIn, enabledPolicy);
    try {
      const source = await readers.resolve(ref);
      expect(source.native.native_ref).toBe(ref);
      sources.local.events.mockReturnValue({
        ...page("offline preview"),
        next_cursor: "antigravity-local-v1-fixture",
      });
      await expect(history.readEvents(ref, null, 20, workspace)).resolves.toMatchObject({
        events: [{ content: "offline preview" }],
        next_cursor: "antigravity-local-v1-fixture",
      });
      expect(writer).not.toHaveBeenCalled();
      expect(sources.acp.list).not.toHaveBeenCalled();
      expect(sources.acp.readEvents).not.toHaveBeenCalled();
      if (ref === ID) {
        await expect(readers.events({ sessionId: ref, limit: 20 })).resolves.toMatchObject({
          events: [{ content: "offline preview" }],
          next_cursor: "antigravity-local-v1-fixture",
        });
        expect(() => history.readHandoff(ref)).toThrow("session-open-elsewhere");
        expect(writer).not.toHaveBeenCalled();
        expect(sources.acp.readHandoff).not.toHaveBeenCalled();
        await expect(
          history.readEvents(ref, "antigravity-v2-fixture", 20, workspace),
        ).resolves.toEqual(page("ACP body"));
        expect(sources.acp.readEvents).toHaveBeenCalledExactlyOnceWith(
          ref,
          "antigravity-v2-fixture",
          20,
          workspace,
        );
        sources.acp.readEvents.mockClear();
        sources.local.trajectoryVersion.mockReturnValue({ appIde: null, cli: "fixture-db" });
        localRecords([]);
        await expect(history.readEvents(ref, null, 20, workspace)).resolves.toEqual(
          page("ACP body"),
        );
        expect(sources.acp.readEvents).toHaveBeenCalledExactlyOnceWith(ref, null, 20, workspace);
      }
    } finally {
      readers.close();
      await history.close();
    }
  });

  it.each([false, true])(
    "reports missing local references from local scan completeness (%s)",
    async (incomplete) => {
      const ref = antigravityLocalRef("app", ID);
      sources.local.list.mockReturnValue({ records: [], incomplete });
      sources.acp.list.mockRejectedValue(new Error("fixture overload"));
      const readers = new SessionReaders(
        {
          get: () => ({ agent: "antigravity", workspace_id: "workspace" }),
          id: (_agent: string, nativeRef: string) => nativeRef,
          workspacePath: () => workspace,
          identitySalt: () => "fixture",
          nativeRefHint: () => ref,
        } as unknown as SessionStore,
        new Commands(),
        acpOptIn,
        { profiles: () => [] },
        undefined,
        undefined,
        { dataDir: workspace, ...enabledPolicy.providerPolicy },
      );
      try {
        await expect(readers.resolve(ref)).rejects.toThrow(
          incomplete ? "antigravity-acp-list" : "session-unavailable",
        );
        expect(sources.acp.list).not.toHaveBeenCalled();
        expect(AntigravityWriter.prototype.refusal).not.toHaveBeenCalled();
      } finally {
        readers.close();
      }
    },
  );
  it.each([
    ["app", "ide"],
    ["ide", "app"],
  ] as const)(
    "deduplicates migrated UUID and workspace pairs and prefers App on a timestamp tie (%s first)",
    async (first, second) => {
      localRecords([record(first), record(second)]);
      const listing = await new AntigravityHistory({}).list(workspace);
      expect(listing.incomplete).toBe(false);
      expect(listing.sessions).toHaveLength(1);
      expect(listing.sessions[0]).toMatchObject({
        native_ref: antigravityLocalRef("app", ID),
        title: "app title",
        cwd: workspace,
        availability: "readable",
      });
    },
  );
  it("prefers the newer IDE history over an older migrated App copy", async () => {
    localRecords([
      { ...record("ide"), updated_at: "2026-11-10T01:00:00Z", title: "newer IDE title" },
      { ...record("app"), updated_at: "2026-11-10T00:00:00Z", title: "older App title" },
    ]);
    const listing = await new AntigravityHistory({}).list(workspace);
    expect(listing.sessions).toHaveLength(1);
    expect(listing.sessions[0]).toMatchObject({
      native_ref: antigravityLocalRef("ide", ID),
      title: "newer IDE title",
      updated_at: "2026-11-10T01:00:00Z",
      cwd: workspace,
    });
  });
  it("keeps distinct UUIDs separate", async () => {
    localRecords([record("app"), record("ide", OTHER_ID)]);
    const listing = await new AntigravityHistory({}).list(workspace);
    expect(new Set(listing.sessions.map((value) => value.native_ref)).size).toBe(2);
  });
  it("keeps workspace ownership separate even when native UUIDs match", async () => {
    localRecords([record("app"), record("ide", ID, otherWorkspace)]);
    const history = new AntigravityHistory({});
    const first = await history.list(workspace),
      second = await history.list(otherWorkspace);
    expect(first.sessions).toHaveLength(1);
    expect(second.sessions).toHaveLength(1);
    expect(first.sessions[0]?.native_ref).toBe(antigravityLocalRef("app", ID));
    expect(second.sessions[0]?.native_ref).toBe(antigravityLocalRef("ide", ID));
    expect(first.sessions[0]?.cwd).not.toBe(second.sessions[0]?.cwd);
  });
  it("reads local history without consulting ACP even if an executable is configured", async () => {
    const history = new AntigravityHistory({
      ...acpOff,
      AGENTKIB_ANTIGRAVITY_ACP_BIN: "/synthetic/bin/agy",
    });
    localRecords([record("app")]);
    expect(await history.list(workspace)).toMatchObject({
      incomplete: false,
      sessions: [{ native_ref: antigravityLocalRef("app", ID) }],
    });
    localRecords([]);
    expect(await history.list(workspace)).toEqual({
      incomplete: false,
      sessions: [],
      retainUnlisted: true,
    });
    expect(sources.acp.list).not.toHaveBeenCalled();
  });
  it("uses only local history when ACP has no launch policy", async () => {
    localRecords([record("app")]);
    const history = new AntigravityHistory(acpOptIn);
    expect(await history.list(workspace)).toMatchObject({
      retainUnlisted: true,
      sessions: [{ native_ref: antigravityLocalRef("app", ID) }],
    });
    expect(sources.acp.list).not.toHaveBeenCalled();
  });
  it("keeps each indexed App/IDE alias when its ACP ID is also listed", async () => {
    localRecords([record("app"), record("ide", OTHER_ID)]);
    sources.acp.list.mockResolvedValue({
      sessions: [{ native_ref: ID }, { native_ref: OTHER_ID }],
      incomplete: false,
    });
    const appAlias = antigravityLocalRef("app", ID);
    const indexed = new Set([appAlias, OTHER_ID]);
    const listing = await new AntigravityHistory(acpOptIn, enabledPolicy).list(workspace, (id) =>
      indexed.has(id),
    );
    expect(listing.sessions.map(({ native_ref }) => native_ref)).toEqual([appAlias, OTHER_ID]);
  });

  it.each(["session-open-elsewhere", "session-unavailable"])(
    "attributes missing ACP coverage on %s without losing local rows or issues",
    async (reason) => {
      const localIssue = { code: "antigravity-local-record", scope: "workspace", id: OTHER_ID };
      sources.local.list.mockReturnValue({
        records: [record("app")],
        incomplete: true,
        issues: [localIssue],
      });
      vi.mocked(AntigravityWriter.prototype.refusal).mockResolvedValueOnce(reason);
      await expect(
        new AntigravityHistory(acpOptIn, enabledPolicy).list(workspace),
      ).resolves.toMatchObject({
        incomplete: true,
        sessions: [{ native_ref: antigravityLocalRef("app", ID) }],
        issues: [localIssue, { code: "antigravity-acp-list", scope: "source" }],
      });
      expect(sources.acp.list).not.toHaveBeenCalled();
    },
  );
  it("preserves local sessions and records incompleteness when configured ACP fails", async () => {
    localRecords([record("app")]);
    sources.acp.list.mockRejectedValue(new Error("configured server failed"));
    expect(await new AntigravityHistory(acpOptIn, enabledPolicy).list(workspace)).toMatchObject({
      incomplete: true,
      sessions: [{ native_ref: antigravityLocalRef("app", ID) }],
      issues: [{ code: "antigravity-acp-list", scope: "source" }],
    });
  });
  it("retains the local catalog when the host switch turns off during a failed ACP list", async () => {
    localRecords([record("app")]);
    let enabled = true;
    sources.acp.list.mockImplementationOnce(async () => {
      enabled = false;
      throw new Error("list interrupted");
    });
    const history = new AntigravityHistory(acpOptIn, {
      providerPolicy: { launchRevision: () => (enabled ? 0 : undefined) },
    });

    const listing = await history.list(workspace);
    expect(sources.acp.list).toHaveBeenCalledExactlyOnceWith(
      workspace,
      undefined,
      expect.any(Function),
    );
    expect(listing).toMatchObject({
      incomplete: false,
      retainUnlisted: true,
      sessions: [{ native_ref: antigravityLocalRef("app", ID) }],
    });
    expect(listing.issues).toBeUndefined();
  });
  it("keeps source failure visible if no local history can be retained", async () => {
    sources.acp.list.mockRejectedValue(new Error("configured server failed"));
    expect(await new AntigravityHistory(acpOptIn, enabledPolicy).list(workspace)).toEqual({
      incomplete: true,
      sessions: [],
      issues: [{ code: "antigravity-acp-list", scope: "source" }],
    });
  });
  it("returns diagnostics from both stores without promoting an unattributed ACP row", async () => {
    sources.local.list.mockReturnValue({
      records: [record("app")],
      incomplete: true,
      issues: [{ code: "antigravity-local-record", scope: "workspace", id: OTHER_ID }],
    });
    sources.acp.list.mockResolvedValue({
      sessions: [],
      incomplete: false,
      issues: [{ code: "antigravity-acp-record", scope: "unattributed", id: "no-workspace" }],
    });
    expect(await new AntigravityHistory(acpOptIn, enabledPolicy).list(workspace)).toMatchObject({
      incomplete: true,
      sessions: [{ native_ref: antigravityLocalRef("app", ID) }],
      issues: [
        { code: "antigravity-local-record", scope: "workspace", id: OTHER_ID },
        { code: "antigravity-acp-record", scope: "unattributed", id: "no-workspace" },
      ],
    });
  });
  it("preserves genuine offline index failure with other successful sources", async () => {
    sources.local.list.mockReturnValue({ records: [record("app")], incomplete: true });
    expect((await new AntigravityHistory({}).list(workspace)).incomplete).toBe(true);
  });
  it("never sends local history to writable ACP document or handoff paths", async () => {
    const history = new AntigravityHistory(acpOptIn, enabledPolicy);
    for (const surface of ["app", "ide"] as const) {
      const ref = antigravityLocalRef(surface, ID);
      expect(() => history.readHandoff(ref)).toThrow("read-only");
      await expect(
        history.readDocument(ref, {
          agent: "antigravity",
          workspace_id: "workspace",
          title: null,
          created_at: null,
          updated_at: null,
          git_branch: null,
        }),
      ).rejects.toThrow("complete history");
    }
    expect(sources.acp.readHandoff).not.toHaveBeenCalled();
    expect(sources.acp.readDocument).not.toHaveBeenCalled();
  });
  it("rejects malformed or foreign-workspace references before reading either source", async () => {
    localRecords([record("app")]);
    const history = new AntigravityHistory(acpOff);
    await expect(
      history.readEvents(antigravityLocalRef("app", ID), null, 20, otherWorkspace),
    ).rejects.toThrow("workspace");
    await expect(history.readEvents(ID, null, 20, otherWorkspace)).rejects.toThrow(
      "antigravity-acp-disabled",
    );
    await expect(history.readEvents(antigravityLocalRef("app", ID), null, 20)).rejects.toThrow(
      "workspace",
    );
    await expect(
      history.readEvents("antigravity-local-v1-app-../escape", null, 20, workspace),
    ).rejects.toThrow("reference");
    expect(sources.runtime.events).not.toHaveBeenCalled();
    expect(sources.local.events).not.toHaveBeenCalled();
    expect(sources.acp.readEvents).not.toHaveBeenCalled();
  });
  it("browses read-only history from local files only: no local-service request, no daemon metadata read", async () => {
    localRecords([{ ...record("app"), availability: "metadata-only" }]);
    const history = new AntigravityHistory({});
    const listing = await history.list(workspace);
    expect(listing.sessions).toMatchObject([{ native_ref: antigravityLocalRef("app", ID) }]);
    // Only the title is left locally: an empty page, not an error.
    await expect(
      history.readEvents(antigravityLocalRef("app", ID), null, 20, workspace),
    ).resolves.toMatchObject({ events: [], next_cursor: null });
    expect(sources.runtime.available).not.toHaveBeenCalled();
    expect(sources.runtime.list).not.toHaveBeenCalled();
    expect(sources.runtime.events).not.toHaveBeenCalled();
  });

  it("reads a title-only record as empty only while its local source reads cleanly", async () => {
    const ref = antigravityLocalRef("app", ID);
    const titleOnly = { ...record("app"), availability: "metadata-only" as const };
    const read = () => new AntigravityHistory({}).readEvents(ref, null, 20, workspace);
    sources.local.events.mockImplementation(() => {
      throw new Error("session-workspace-mismatch");
    });
    localRecords([titleOnly]);
    await expect(read()).resolves.toMatchObject({ events: [], next_cursor: null });
    expect(sources.local.events).not.toHaveBeenCalled();

    // The body database is temporarily unreadable: the summary still lists the title.
    sources.local.list.mockImplementation(() => ({
      records: [titleOnly],
      incomplete: true,
      issues: [{ surface: "app", code: "antigravity-database-source", scope: "source" }],
    }));
    await expect(read()).rejects.toThrow("session-workspace-mismatch");

    // Found on the first look, gone on the second: ownership is no longer proven.
    let calls = 0;
    sources.local.list.mockImplementation(() => ({
      records: calls++ ? [] : [titleOnly],
      incomplete: false,
    }));
    await expect(read()).rejects.toThrow("session-workspace-mismatch");
    expect(sources.runtime.events).not.toHaveBeenCalled();
  });

  it.each([
    ["app", "ide", undefined, true],
    ["ide", "app", undefined, true],
    ["app", "ide", "ide", false],
  ] as const)(
    "reads a %s title-only record when only %s fails, unless that summary proved it (%s)",
    async (surface, failing, evidenceSurface, empty) => {
      const ref = antigravityLocalRef(surface, ID);
      const titleOnly = {
        ...record(surface),
        availability: "metadata-only" as const,
        ...(evidenceSurface && { evidenceSurface }),
      };
      sources.local.events.mockImplementation(() => {
        throw new Error("session-workspace-mismatch");
      });
      sources.local.list.mockImplementation(() => ({
        records: [titleOnly],
        incomplete: true,
        issues: [{ surface: failing, code: "antigravity-database-source", scope: "source" }],
      }));
      const read = new AntigravityHistory({}).readEvents(ref, null, 20, workspace);
      if (empty) await expect(read).resolves.toMatchObject({ events: [], next_cursor: null });
      else await expect(read).rejects.toThrow("session-workspace-mismatch");
    },
  );

  it.each(["0", "1"])(
    "keeps local pages isolated from the App daemon with ACP=%s",
    async (value) => {
      const source = record("app");
      localRecords([source]);
      sources.runtime.available.mockReturnValue(true);
      sources.runtime.list.mockResolvedValue([record("ide", OTHER_ID)]);
      sources.runtime.events.mockResolvedValue(page("live daemon body"));
      const history = new AntigravityHistory(
        { AGENTKIB_ENABLE_ANTIGRAVITY_ACP: value },
        enabledPolicy,
      );
      expect(await history.list(workspace)).toMatchObject({
        incomplete: false,
        sessions: [{ native_ref: antigravityLocalRef("app", ID) }],
      });
      const cursor = `antigravity-local-v1-${"b".repeat(64)}-10`;
      for (const offset of [null, cursor]) {
        await expect(
          history.readEvents(antigravityLocalRef("app", ID), offset, 20, workspace),
        ).resolves.toEqual(page("offline preview"));
        expect(sources.local.events).toHaveBeenLastCalledWith("app", ID, workspace, offset, 20);
      }
      expect(sources.runtime.construct).not.toHaveBeenCalled();
      expect(sources.runtime.available).not.toHaveBeenCalled();
      expect(sources.runtime.list).not.toHaveBeenCalled();
      expect(sources.runtime.events).not.toHaveBeenCalled();
      expect(sources.acp.list).toHaveBeenCalledTimes(value === "1" ? 1 : 0);
    },
  );
  it.each([
    ["first page", "after native listing"],
    ["document", "after native listing"],
    ["first page", "during writer check"],
    ["document", "during writer check"],
    ["first page", "writer refusal"],
    ["document", "writer refusal"],
    ["first page", "stable"],
    ["document", "stable"],
  ] as const)(
    "keeps the resolved CLI source for a %s if the App appears %s",
    async (read, timing) => {
      const appAppears = () => {
        localRecords([record("app")]);
        sources.local.trajectoryVersion.mockReturnValue({ appIde: "fixture-pb" });
      };
      sources.acp.list.mockImplementation(async () => {
        if (timing === "after native listing") appAppears();
        return {
          sessions: [{ agent: "antigravity", native_ref: ID, availability: "readable" }],
          incomplete: false,
        };
      });
      vi.spyOn(AntigravityWriter.prototype, "refusal").mockImplementation(async (fresh) => {
        if (fresh && (timing === "during writer check" || timing === "writer refusal"))
          appAppears();
        return fresh && timing === "writer refusal" ? "session-open-elsewhere" : null;
      });
      sources.acp.readEvents.mockResolvedValue(page("ACP body"));
      sources.acp.readDocument.mockResolvedValue({ turns: [{ content: "ACP body" }] });
      const store = {
        get: () => ({
          id: ID,
          agent: "antigravity",
          workspace_id: "workspace",
          availability: "readable",
          title: "Native fixture",
          created_at: null,
          updated_at: null,
          git_branch: null,
        }),
        id: (_agent: string, nativeRef: string) => nativeRef,
        workspacePath: () => workspace,
        identitySalt: () => "fixture",
        nativeRefHint: () => ID,
      } as unknown as SessionStore;
      const commands = new Commands();
      const readers = new SessionReaders(
        store,
        commands,
        acpOptIn,
        { profiles: () => [] },
        undefined,
        undefined,
        { dataDir: workspace, ...enabledPolicy.providerPolicy },
      );
      try {
        const pending =
          read === "first page"
            ? readers.events({ sessionId: ID, limit: 20 })
            : readers.document(ID);
        if (timing === "stable") {
          await expect(pending).resolves.toMatchObject(
            read === "first page" ? page("ACP body") : { turns: [{ content: "ACP body" }] },
          );
          expect(
            read === "first page" ? sources.acp.readEvents : sources.acp.readDocument,
          ).toHaveBeenCalledOnce();
        } else {
          await expect(pending).rejects.toThrow(
            timing === "writer refusal" ? "session-open-elsewhere" : "TRANSCRIPT_UNREADABLE",
          );
          expect(sources.acp.readEvents).not.toHaveBeenCalled();
          expect(sources.acp.readDocument).not.toHaveBeenCalled();
          expect(sources.local.events).not.toHaveBeenCalled();
        }
        expect(sources.acp.list).toHaveBeenCalledOnce();
      } finally {
        readers.close();
        commands.close();
      }
    },
  );

  it("leaves ACP identity routing intact and closes its subprocess provider", async () => {
    sources.acp.readEvents.mockResolvedValue(page("ACP body"));
    const history = new AntigravityHistory(acpOptIn, enabledPolicy);
    expect(await history.readEvents("opaque-acp-session", null, 20, workspace)).toEqual(
      page("ACP body"),
    );
    expect(sources.acp.readEvents).toHaveBeenCalledWith("opaque-acp-session", null, 20, workspace);
    expect(sources.runtime.events).not.toHaveBeenCalled();
    history.close();
    expect(sources.acp.close).toHaveBeenCalledOnce();
  });
});
