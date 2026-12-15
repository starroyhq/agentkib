import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ContextType, use } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  type Access,
  type ConversationSessionSummary,
  type ResolvedHistoryReference,
  type WebClient,
} from "@agentkib/web-client";
import {
  acceptSessionDegradationScope,
  trackSessionInput,
} from "../../../../../packages/session-ui/src/conversation/sessions/session-control-notice";
import { readRejectedSessionDraft } from "../../../../../packages/session-ui/src/session-continuation-drafts";
import {
  homeSessionCopy,
  interactionCardCopy,
  newSessionCopy,
  openSessionContinuation,
  readSessionContinuation,
  sessionContinuationToken,
  sessionDegradationMemory,
  pendingScope,
  rememberPending,
  SessionPlatformProvider,
} from "@agentkib/session-ui";
import { dictionaries } from "@/features/conversation/i18n";
import { sessionCopyForSurface } from "@/features/conversation/session-copy";
import { SessionWorkspace } from "./session-workspace";
import { webSessionPlatform } from "@/features/conversation/session-platform";
import { NewSessionEntryContext } from "./new-session/new-session-pane";
import { webNewSessionDraft } from "./new-session/web-new-session-draft";
import { Route as SessionDetailRoute } from "@/routes/_session.sessions.$sessionId";

const fixture = vi.hoisted(() => ({
  navigate: vi.fn(),
  session: undefined as unknown as Record<string, unknown>,
  pathname: "/sessions",
  locationState: {} as Record<string, unknown>,
  wide: false,
  catalog: undefined as { reviewLane?: boolean } | undefined,
  entry: undefined as ContextType<typeof NewSessionEntryContext> | undefined,
  renderDetail: false,
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({
    options,
    useParams: () => ({ sessionId: fixture.pathname.split("/").at(-1) }),
  }),
  useLocation: ({
    select,
  }: {
    select: (value: { pathname: string; state: Record<string, unknown> }) => unknown;
  }) => select({ pathname: fixture.pathname, state: fixture.locationState }),
  useRouter: () => ({ state: { location: { pathname: fixture.pathname } } }),
  useNavigate: () => fixture.navigate,
  Outlet: () => {
    fixture.entry = use(NewSessionEntryContext);
    const Detail = SessionDetailRoute.options.component;
    if (fixture.renderDetail && Detail) return <Detail />;
    return <div data-testid="outlet" />;
  },
}));
vi.mock("@/features/conversation/web-session-context", () => ({
  useSession: () => fixture.session,
}));
vi.mock("@/features/conversation/features/catalog/session-catalog", () => ({
  SessionCatalog: (props: { reviewLane?: boolean }) => {
    fixture.catalog = props;
    return null;
  },
}));
vi.mock("./home/use-media-query", () => ({ useMediaQuery: () => fixture.wide }));
vi.mock("./new-session/new-session-composer", () => ({
  NewSessionComposer: () => <section aria-label="composer" />,
}));

const home = homeSessionCopy("en-US");
function session(
  id: string,
  continuation?: ConversationSessionSummary["continuation"],
): ConversationSessionSummary {
  return {
    id,
    workspace_id: "north",
    agent: "codex",
    title: id,
    updated_at: "2026-11-11T10:00:00.000Z",
    archived: false,
    sidechain: false,
    availability: "readable",
    continuation,
  };
}
function setup(
  device: { send: boolean; manage: boolean } = { send: true, manage: true },
  overrides?: {
    sessions?: ConversationSessionSummary[];
    pendingSessions?: Record<string, boolean>;
    indexEnabled?: boolean;
    selected?: ConversationSessionSummary;
  },
) {
  const leaveSession = vi.fn();
  fixture.session = {
    t: dictionaries["en-US"],
    locale: "en-US",
    origin: "http://127.0.0.1:1423",
    client: {},
    selected: overrides?.selected?.id ?? "",
    current: overrides?.selected,
    modal: undefined,
    live: undefined,
    access: {
      status: "approved",
      bootId: "boot",
      experimentalEnabled: true,
      device: { id: "browser", name: "My iPad", approve: true, ...device },
    },
    sessions: overrides?.sessions ?? [
      session("approval", { status: "awaiting-approval" }),
      session("question", { status: "waiting-input" }),
      session("running", { status: "running", executionLocation: "agentkib" }),
      session("idle"),
    ],
    excludedSessionIds: new Set(),
    workspaces: [{ id: "north", name: "northstar-api", path: "/demo/northstar-api" }],
    pendingSessions: overrides?.pendingSessions ?? {},
    indexEnabled: overrides?.indexEnabled ?? true,
    setModal: vi.fn(),
    refresh: vi.fn(),
    post: vi.fn(),
    choose: vi.fn(),
    leaveSession,
  };
  const ui = () => (
    <SessionPlatformProvider platform={webSessionPlatform}>
      <SessionWorkspace />
    </SessionPlatformProvider>
  );
  const view = render(ui());
  return { leaveSession, refreshRoute: () => view.rerender(ui()) };
}

describe("Web home in the workspace", () => {
  beforeEach(() => {
    sessionStorage.clear();
    fixture.navigate.mockReset();
    fixture.pathname = "/sessions";
    fixture.locationState = {};
    fixture.wide = false;
    fixture.entry = undefined;
    fixture.renderDetail = false;
  });
  afterEach(cleanup);

  it("keeps the staged continuation through the route change and picks the source workspace", () => {
    const source = { ...session("legacy"), agent: "antigravity" } as const;
    fixture.pathname = "/sessions/legacy";
    const { leaveSession, refreshRoute } = setup(undefined, { selected: source });
    const file = new File(["bytes"], "original.png", { type: "image/png" });
    const continueDraft = fixture.entry?.onContinueInNewSession;
    expect(continueDraft).toBeTypeOf("function");
    act(() => continueDraft?.({ text: "Draft text", files: [file], references: [] }));
    expect(leaveSession).toHaveBeenCalledOnce();
    expect(fixture.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/sessions/new",
      state: { continuedDraftId: expect.any(String) },
    });
    fixture.pathname = "/sessions/new";
    fixture.locationState = fixture.navigate.mock.lastCall?.[0].state;
    refreshRoute();
    expect(fixture.entry?.continuedDraft?.read().draft).toMatchObject({
      text: "Draft text",
      target: { agent: "antigravity", workspaceId: "north" },
    });
    expect(fixture.entry?.continuedDraft?.read().draft.files[0]).toBe(file);
  });

  it("restores edits, files and references on forward without replacing the ordinary draft", () => {
    const source = { ...session("legacy"), agent: "antigravity" } as const;
    fixture.pathname = "/sessions/legacy";
    const { refreshRoute } = setup(undefined, { sessions: [source], selected: source });
    const ordinary = webNewSessionDraft(
      fixture.session.client as Parameters<typeof webNewSessionDraft>[0],
      "browser",
    );
    ordinary.update(() => ({
      text: "Independent draft",
      target: { agent: "codex", workspaceId: "south" },
    }));
    const file = new File(["bytes"], "original.png", { type: "image/png" });
    const reference: ResolvedHistoryReference = {
      reference: {
        sessionId: "legacy",
        recordId: "answer",
        chunkId: "text",
        sourceRevision: "source",
        start: 0,
        end: 4,
        contentHash: "hash",
      },
      title: "Quoted reply",
      agent: "antigravity",
      kind: "assistant",
      toolName: null,
      content: "Text",
    };

    act(() =>
      fixture.entry?.onContinueInNewSession?.({
        text: "Before",
        files: [file],
        references: [reference],
      }),
    );
    const historyEntry = fixture.navigate.mock.lastCall?.[0] as { state?: Record<string, unknown> };
    fixture.pathname = "/sessions/new";
    fixture.locationState = historyEntry.state ?? {};
    refreshRoute();
    const staged = fixture.entry?.continuedDraft;
    expect(staged?.read().draft.text).toBe("Before");
    act(() => staged?.update(() => ({ text: "Edited in new session" })));

    fixture.pathname = "/sessions/legacy";
    fixture.locationState = {};
    refreshRoute();
    expect(fixture.entry?.continuedDraft).toBeUndefined();

    fixture.pathname = "/sessions/new";
    refreshRoute();
    expect(fixture.entry?.continuedDraft).toBeUndefined();
    expect(ordinary.read().draft).toMatchObject({
      text: "Independent draft",
      target: { agent: "codex", workspaceId: "south" },
    });

    fixture.locationState = historyEntry.state ?? {};
    refreshRoute();
    const restored = fixture.entry?.continuedDraft?.read().draft;
    expect(restored).toMatchObject({
      text: "Edited in new session",
      target: { agent: "antigravity", workspaceId: "north" },
    });
    expect(restored?.files[0]).toBe(file);
    expect(restored?.historyReferences?.[0]).toBe(reference);

    // The same record can become metadata-only after its write was refused.
    fixture.pathname = "/sessions/legacy";
    fixture.locationState = {};
    fixture.session.sessions = [{ ...source, availability: "metadata-only" }];
    fixture.session.selected = "";
    fixture.session.current = undefined;
    fixture.renderDetail = true;
    refreshRoute();
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    fixture.renderDetail = false;
    fixture.pathname = "/sessions/new";
    fixture.locationState = fixture.navigate.mock.lastCall?.[0].state;
    refreshRoute();
    expect(fixture.entry?.continuedDraft).not.toBe(staged);
    expect(fixture.entry?.continuedDraft?.read().draft.text).toBe("");

    fixture.locationState = historyEntry.state ?? {};
    refreshRoute();
    expect(fixture.entry?.continuedDraft).toBe(staged);
    expect(fixture.entry?.continuedDraft?.read().draft.text).toBe("Edited in new session");
    expect(fixture.entry?.continuedDraft?.read().draft.files[0]).toBe(file);
    expect(fixture.entry?.continuedDraft?.read().draft.historyReferences?.[0]).toBe(reference);
  });

  it.each([false, true])(
    "preserves the edited continuation and the exact refusal through a cold route (another send: %s)",
    async (overlap) => {
      fixture.pathname = "/sessions/legacy";
      fixture.renderDetail = true;
      const original: ConversationSessionSummary = { ...session("legacy"), agent: "antigravity" };
      const catalog = { current: [original] };
      const { refreshRoute } = setup(undefined, { sessions: catalog.current });
      const client = fixture.session.client as WebClient;
      const access = fixture.session.access as Access;
      acceptSessionDegradationScope(client, access);
      const file = new File(["original image"], "original.png", { type: "image/png" });
      const editedFile = new File(["new image"], "new.png", { type: "image/png" });
      const reference: ResolvedHistoryReference = {
        reference: {
          sessionId: "legacy",
          recordId: "answer",
          chunkId: "text",
          sourceRevision: "source",
          start: 0,
          end: 4,
          contentHash: "hash",
        },
        title: "Quote",
        agent: "antigravity",
        kind: "assistant",
        toolName: null,
        content: "Text",
      };
      const submitted = {
        text: "  Original\nsecond line  ",
        files: [file],
        references: [reference],
      };
      let reject!: (error: ApiError) => void;
      const response = new Promise<never>((_, fail) => {
        reject = fail;
      });
      const send = vi.fn(() => response);
      const dispatch = trackSessionInput(
        client,
        {
          current: original,
          requestId: "old",
          access,
          draft: submitted,
          observed: { revision: 1 },
        },
        { current: access },
        catalog,
        () => "control_preflight_rejected",
        send,
      ).catch((error: unknown) => error);
      let accept!: () => void;
      const secondResponse = new Promise((resolve) => {
        accept = () => resolve({ accepted: true, requestId: "newer", sessionId: original.id });
      });
      const secondSend = vi.fn(() => secondResponse);
      const secondDispatch = overlap
        ? trackSessionInput(
            client,
            {
              current: original,
              requestId: "newer",
              access,
              draft: {
                text: "An independent submitted message",
                files: [editedFile],
                references: [],
              },
              observed: { revision: 1 },
            },
            { current: access },
            catalog,
            () => "control_preflight_rejected",
            secondSend,
          )
        : undefined;

      catalog.current = [{ ...original, availability: "metadata-only" }];
      fixture.session.sessions = catalog.current;
      refreshRoute();
      fireEvent.click(screen.getByRole("button", { name: "New session" }));
      fixture.pathname = "/sessions/new";
      fixture.renderDetail = false;
      const editedRoute = fixture.navigate.mock.lastCall?.[0].state;
      fixture.locationState = editedRoute;
      refreshRoute();
      const continued = fixture.entry?.continuedDraft;
      expect(continued).toBeDefined();
      const edited = { text: "  New first line\nNew second line  ", files: [editedFile] };
      act(() => continued?.update(() => edited));

      fixture.pathname = "/sessions";
      refreshRoute();
      await act(async () => {
        reject(new ApiError(409, "control_preflight_rejected", "not-dispatched"));
        await dispatch;
      });
      fixture.pathname = "/sessions/new";
      refreshRoute();

      expect(fixture.entry?.continuedDraft).toBe(continued);
      expect(continued?.read().draft).toMatchObject(edited);
      expect(continued?.read().draft.historyReferences).toEqual([]);
      if (overlap) {
        expect(readRejectedSessionDraft(client, original, access)?.text).toBe(
          "An independent submitted message",
        );
      } else {
        expect(readRejectedSessionDraft(client, original, access)).toEqual(submitted);
        expect(readRejectedSessionDraft(client, original, access)?.files[0]).toBe(file);
      }

      // The same cold source can still open the original rejected request.
      fixture.pathname = "/sessions/legacy";
      fixture.renderDetail = true;
      fixture.locationState = {};
      refreshRoute();
      fireEvent.click(screen.getByRole("button", { name: "New session" }));
      fixture.pathname = "/sessions/new";
      fixture.renderDetail = false;
      fixture.locationState = fixture.navigate.mock.lastCall?.[0].state;
      refreshRoute();
      expect(fixture.entry?.continuedDraft?.read().draft).toMatchObject({
        text: submitted.text,
        historyReferences: [reference],
      });
      expect(fixture.entry?.continuedDraft?.read().draft.files[0]).toBe(file);
      if (secondDispatch) {
        await act(async () => {
          accept();
          await secondDispatch;
        });
        expect(fixture.entry?.continuedDraft?.read().draft).toMatchObject({
          text: submitted.text,
          historyReferences: [reference],
        });
        expect(fixture.entry?.continuedDraft?.read().draft.files[0]).toBe(file);
        expect(secondSend).toHaveBeenCalledOnce();
      }
      fixture.locationState = editedRoute;
      refreshRoute();
      expect(fixture.entry?.continuedDraft).toBe(continued);
      expect(continued?.read().draft.files[0]).toBe(editedFile);
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    "retires the matching accepted retry without taking another draft (edited mirror: %s)",
    async (edited) => {
      const source = { ...session("legacy"), agent: "antigravity" } as const;
      setup(undefined, { sessions: [source], selected: source });
      const client = fixture.session.client as WebClient;
      const access = fixture.session.access as Access;
      const file = new File(["image"], "retry.png", { type: "image/png" });
      const draft = { text: "First refused request", files: [file], references: [] };
      const independent = { text: "Second refused request", files: [], references: [] };
      acceptSessionDegradationScope(client, access);
      const dispatch = <T,>(requestId: string, input: typeof draft, send: () => Promise<T>) =>
        trackSessionInput(
          client,
          { current: source, requestId, access, draft: input, observed: { revision: 1 } },
          { current: access },
          { current: [source] },
          () => "control_preflight_rejected",
          send,
        );
      const refuse = () =>
        Promise.reject(new ApiError(409, "control_preflight_rejected", "not-dispatched"));
      await expect(dispatch("old", draft, refuse)).rejects.toBeInstanceOf(ApiError);
      const mirror = openSessionContinuation(client, source, access, draft, "old")!;
      const token = sessionContinuationToken(mirror);
      if (edited) mirror.update(() => ({ text: "Independent edit in the new session" }));
      await expect(
        dispatch("wrong-ack", draft, async () => ({
          accepted: true,
          requestId: "other",
          sessionId: source.id,
        })),
      ).rejects.toMatchObject({ controlOutcome: "unknown" });
      expect(readSessionContinuation(client, source, access, token)).toBe(mirror);
      expect(openSessionContinuation(client, source, access, draft, "old")).toBeUndefined();
      const unexpectedDispatch = vi.fn();
      await expect(dispatch("blocked-retry", draft, unexpectedDispatch)).rejects.toBeInstanceOf(
        ApiError,
      );
      expect(unexpectedDispatch).not.toHaveBeenCalled();
      sessionDegradationMemory(client).settleInput(client, source, access, "wrong-ack", {
        kind: "refused",
        reason: "control_preflight_rejected",
      });

      type Accepted = { accepted: true; requestId: string; sessionId: string };
      let accept!: (result: Accepted) => void;
      const response = new Promise<Accepted>((resolve) => {
        accept = resolve;
      });
      const retry = dispatch("retry", draft, () => response);
      await expect(dispatch("another", independent, refuse)).rejects.toBeInstanceOf(ApiError);
      accept({ accepted: true, requestId: "retry", sessionId: source.id });
      await retry;

      expect(openSessionContinuation(client, source, access, draft, "old")).toBeUndefined();
      expect(readRejectedSessionDraft(client, source, access)).toEqual(independent);
      expect(readSessionContinuation(client, source, access, token)).toBe(
        edited ? mirror : undefined,
      );
      expect(mirror.read().draft.text).toBe(edited ? "Independent edit in the new session" : "");
      expect(mirror.read().draft.files).toEqual(edited ? [file] : []);
      expect(
        openSessionContinuation(client, source, access, independent, "another")?.read().draft.text,
      ).toBe(independent.text);
    },
  );

  it("does not let a click carrying an earlier authority replace the current continuation", () => {
    const source = { ...session("legacy"), agent: "antigravity" } as const;
    setup(undefined, { sessions: [source], selected: source });
    const client = fixture.session.client as WebClient;
    const access = fixture.session.access as Access;
    const nextAccess: Access = {
      ...access,
      device: { ...access.device!, id: "new-device" },
    };
    const draft = { text: "New device's draft", files: [], references: [] };
    acceptSessionDegradationScope(client, nextAccess);
    const current = openSessionContinuation(client, source, nextAccess, draft)!;
    const token = sessionContinuationToken(current);

    expect(openSessionContinuation(client, source, access, draft, "stale-request")).toBeUndefined();
    expect(readSessionContinuation(client, source, nextAccess, token)).toBe(current);
    expect(current.read().draft.text).toBe(draft.text);
  });

  it("invalidates a staged draft on device change and refuses replay of its navigation entry", () => {
    const source = { ...session("legacy"), agent: "antigravity" } as const;
    fixture.pathname = "/sessions/legacy";
    const { refreshRoute } = setup(undefined, { sessions: [source], selected: source });
    act(() =>
      fixture.entry?.onContinueInNewSession?.({ text: "Private draft", files: [], references: [] }),
    );
    const access = fixture.session.access as import("@agentkib/web-client").Access;
    const historyEntry = fixture.navigate.mock.lastCall?.[0] as { state: Record<string, unknown> };
    fixture.pathname = "/sessions/new";
    fixture.locationState = historyEntry.state;
    refreshRoute();
    expect(fixture.entry?.continuedDraft?.read().draft.text).toBe("Private draft");
    fixture.session.access = { ...access, device: { ...access.device!, id: "different-device" } };
    refreshRoute();
    expect(fixture.entry?.continuedDraft).toBeUndefined();
    expect(fixture.entry?.expiredContinuation).toBe(true);
    fixture.session.access = access;
    refreshRoute();
    expect(fixture.entry?.continuedDraft).toBeUndefined();
    expect(fixture.entry?.expiredContinuation).toBe(true);
  });

  it("withholds continuation from a browser that cannot create sessions", () => {
    fixture.pathname = "/sessions/legacy";
    setup(
      { send: true, manage: false },
      { selected: { ...session("legacy"), agent: "antigravity" } },
    );
    expect(fixture.entry?.onContinueInNewSession).toBeUndefined();
    expect(fixture.navigate).not.toHaveBeenCalled();
  });

  it("offers creation on a metadata-only Antigravity route without choosing the old session", () => {
    fixture.pathname = "/sessions/legacy";
    fixture.renderDetail = true;
    const coldRecord: ConversationSessionSummary = {
      ...session("legacy"),
      title: "CLI session without cached history",
      agent: "antigravity",
      availability: "metadata-only",
    };
    const { leaveSession } = setup(undefined, { sessions: [coldRecord] });
    expect(
      screen.getByRole("heading", { name: "CLI session without cached history" }),
    ).toBeVisible();
    expect(
      screen.getByText("History not loaded to avoid waking unconfirmed prior work"),
    ).toBeVisible();
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "New session" }));
    expect(fixture.session.choose).not.toHaveBeenCalled();
    expect(leaveSession).toHaveBeenCalledOnce();
    expect(fixture.navigate).toHaveBeenCalledExactlyOnceWith({
      to: "/sessions/new",
      state: { continuedDraftId: expect.any(String) },
    });
  });

  it("counts what needs the person beside Home and on the bell", async () => {
    setup();
    const entry = screen.getByRole("button", { name: `${home.home} · ${home.needsYou} 2` });
    expect(entry).toHaveAttribute("aria-current", "page");
    const copy = sessionCopyForSurface("en-US", "web");
    const trigger = screen.getByRole("button", { name: `${copy.pending} (2)` });
    expect(trigger).toHaveClass("size-11");
    fireEvent.click(trigger);
    const dialog = within(screen.getByRole("dialog", { name: copy.pending }));
    const card = interactionCardCopy("en-US");
    await waitFor(() => expect(dialog.getByText(card.waitingApproval)).toBeVisible());
    expect(dialog.getByText(card.waitingAnswer)).toBeVisible();
    expect(dialog.queryByRole("button", { name: "running" })).not.toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: "idle" })).not.toBeInTheDocument();
    fireEvent.click(dialog.getByRole("button", { name: "question" }));
    expect(fixture.navigate).toHaveBeenCalledWith({
      to: "/sessions/$sessionId",
      params: { sessionId: "question" },
    });
  });

  it("hides the bell for an empty home group even when other sessions have pending controls", () => {
    rememberPending(pendingScope("http://127.0.0.1:1423", "browser"), {
      requestId: "11111111-1111-4111-8111-111111111111",
      sessionId: "outside-home",
      kind: "stop",
    });
    setup(undefined, {
      sessions: [session("idle")],
      pendingSessions: { "outside-home": true },
    });
    const title = sessionCopyForSurface("en-US", "web").pending;
    expect(screen.queryByRole("button", { name: new RegExp(title) })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: home.home, pressed: true })).toBeInTheDocument();
  });

  it("only lists approvals and questions on the bell when the home has other needs", async () => {
    setup(undefined, {
      sessions: [
        session("approval", { status: "awaiting-approval" }),
        session("uncertain", { status: "outcome-unknown" }),
        {
          ...session("paused delegation"),
          orchestration: { role: "lead", workers: 1, paused: true, reason: "auto-turn-limit" },
        },
      ],
    });
    const copy = sessionCopyForSurface("en-US", "web");
    fireEvent.click(screen.getByRole("button", { name: `${copy.pending} (1)` }));
    const dialog = within(screen.getByRole("dialog", { name: copy.pending }));
    await waitFor(() => expect(dialog.getByRole("button", { name: "approval" })).toBeVisible());
    expect(dialog.queryByRole("button", { name: "uncertain" })).not.toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: "paused delegation" })).not.toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: copy.refresh })).not.toBeInTheDocument();
  });

  it("returns home from the AgentKib mark and from Home", () => {
    const { leaveSession } = setup();
    fireEvent.click(screen.getByRole("button", { name: `AgentKib · ${home.home}` }));
    fireEvent.click(screen.getByRole("button", { name: `${home.home} · ${home.needsYou} 2` }));
    expect(leaveSession).toHaveBeenCalledTimes(2);
    expect(fixture.navigate).toHaveBeenCalledWith({ to: "/sessions" });
  });

  it("switches between the home and all sessions at phone width", () => {
    setup();
    const directory = screen.getByRole("complementary");
    const homeTab = screen.getByRole("button", { name: home.home, pressed: true });
    expect(directory).toHaveClass("hidden");
    fireEvent.click(screen.getByRole("button", { name: home.allSessions, pressed: false }));
    expect(directory).not.toHaveClass("hidden");
    expect(homeTab).toHaveAttribute("aria-pressed", "false");
    // The authorized browser and sign-out stay with all sessions.
    expect(within(directory).getByText("My iPad")).toBeInTheDocument();
  });

  it("leaves unread results to the home beside the directory on a wide screen", () => {
    fixture.wide = true;
    setup();
    expect(fixture.catalog?.reviewLane).toBe(false);
    cleanup();
    // Reading a session, the directory lists them again.
    fixture.pathname = "/sessions/approval";
    setup();
    expect(fixture.catalog?.reviewLane).toBe(true);
    cleanup();
    // At phone width the home and the directory take turns, so the directory keeps them.
    fixture.wide = false;
    fixture.pathname = "/sessions";
    setup();
    expect(fixture.catalog?.reviewLane).toBe(true);
  });

  it("opens a full new-session page from the phone-width +", () => {
    const { leaveSession } = setup();
    const plus = screen.getByRole("button", { name: newSessionCopy("en-US").newSession });
    expect(plus).toBeEnabled();
    expect(plus).not.toHaveAttribute("data-session-disabled-icon");
    expect(plus).not.toHaveAttribute("data-session-disabled-action");
    fireEvent.click(plus);
    expect(leaveSession).toHaveBeenCalledOnce();
    expect(fixture.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/sessions/new" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    cleanup();
    setup(undefined, { indexEnabled: false });
    const disabledPlus = screen.getByRole("button", { name: newSessionCopy("en-US").newSession });
    expect(disabledPlus).toBeDisabled();
    expect(disabledPlus).toHaveAttribute("data-session-disabled-icon", "true");
    expect(disabledPlus).not.toHaveAttribute("data-session-disabled-action");
    cleanup();
    setup({ send: false, manage: true });
    expect(
      screen.queryByRole("button", { name: newSessionCopy("en-US").newSession }),
    ).not.toBeInTheDocument();
  });

  it("uses one wide sidebar entry with no browser shortcut, and highlights it on the new page", () => {
    fixture.wide = true;
    setup();
    const name = newSessionCopy("en-US").newSession;
    const entry = screen.getByRole("button", { name });
    expect(within(screen.getByRole("complementary")).getByRole("button", { name })).toBe(entry);
    expect(entry).not.toHaveAttribute("aria-keyshortcuts");
    expect(entry).not.toHaveAttribute("data-session-disabled-action");
    expect(entry).not.toHaveAttribute("data-session-disabled-icon");
    fireEvent.keyDown(window, { key: "n", metaKey: true });
    expect(fixture.navigate).not.toHaveBeenCalled();
    fireEvent.click(entry);
    expect(fixture.navigate).toHaveBeenCalledExactlyOnceWith({ to: "/sessions/new" });
    cleanup();
    fixture.pathname = "/sessions/new";
    setup();
    expect(screen.getByRole("button", { name })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("heading", { name })).toBeInTheDocument();
    cleanup();
    setup({ send: false, manage: true });
    const disabledEntry = screen.getByRole("button", { name });
    expect(disabledEntry).toBeDisabled();
    expect(disabledEntry).toHaveAttribute("data-session-disabled-action", "true");
    expect(disabledEntry).not.toHaveAttribute("data-session-disabled-icon");
  });
});
