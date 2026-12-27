// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dictionaries } from "@/features/conversation/i18n";
import { render } from "@/features/conversation/web-reader-test-utils";
import { NewSessionEntryContext } from "./new-session/new-session-pane";
import { SessionReader } from "@/features/conversation/features/sessions/web-session-reader";
import { useSession } from "@/features/conversation/web-session-context";

vi.mock("@/features/conversation/web-session-context", () => ({
  useSession: vi.fn(),
}));

let state: ReturnType<typeof useSession>;

beforeEach(() => {
  state = {
    selected: "first",
    access: {
      status: "approved",
      protocolVersion: 2,
      experimentalEnabled: true,
      device: { id: "browser", accessMode: "full", send: true },
    },
    current: {
      id: "first",
      agent: "antigravity",
      workspace_id: "workspace",
      availability: "readable",
    },
    t: dictionaries["en-US"],
    locale: "en-US",
    page: { events: [], warnings: [] },
    scroll: { current: null },
    historyReferences: [],
    selectedOutcomes: [{ sessionId: "first", kind: "send", requestId: "unknown-request" }],
    earlier: vi.fn(),
    online: true,
    live: {
      sessionId: "first",
      status: "outcome-unknown",
      reason: "control-outcome-unconfirmed",
      preservationState: "unknown-unproven",
      requestId: "unknown-request",
      draftProjection: { text: "Original unknown draft", items: [] },
      explicitNewIntentAvailable: true,
      revision: 1,
      sendEnabled: false,
      approvals: [],
      questions: [],
    },
    message: "Original unknown draft",
    setMessage: vi.fn(),
    setHistoryReferences: vi.fn(),
    control: vi.fn(),
    canSend: false,
    canStop: false,
    controlReady: false,
    busy: false,
    refresh: vi.fn(),
    sourceTitle: vi.fn(),
    client: {},
  } as unknown as ReturnType<typeof useSession>;
  vi.mocked(useSession).mockImplementation(() => state);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("unknown preservation binding in the production Web SessionReader", () => {
  it("renders the card through the real reader and follows unknown to settled", () => {
    const onContinueInNewSession = vi.fn();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const view = render(
      <NewSessionEntryContext.Provider value={{ onContinueInNewSession }}>
        <SessionReader />
      </NewSessionEntryContext.Provider>,
    );

    expect(view.container.querySelector("[data-session-preservation-root]")).not.toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Send outcome unconfirmed");
    expect(screen.getByText("Original unknown draft")).toBeVisible();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("Original unknown draft");

    const newIntent = screen.getByRole("button", { name: "Send as a new request" });
    fireEvent.click(screen.getByRole("checkbox", { name: "I understand it may run twice" }));
    fireEvent.click(newIntent);
    expect(onContinueInNewSession).toHaveBeenCalledOnce();
    expect(onContinueInNewSession.mock.calls[0]?.[1]).toBe("unknown-request");

    state = {
      ...state,
      live: { ...state.live, preservationState: "unknown-fenced" },
    } as unknown as ReturnType<typeof useSession>;
    view.rerender(
      <NewSessionEntryContext.Provider value={{ onContinueInNewSession }}>
        <SessionReader />
      </NewSessionEntryContext.Provider>,
    );
    expect(
      view.container.querySelector(
        '[data-session-preservation-root][data-session-preservation-state="unknown-fenced"]',
      ),
    ).not.toBeNull();

    state = {
      ...state,
      live: {
        ...state.live,
        status: "idle",
        reason: undefined,
        preservationState: undefined,
      },
      page: {
        events: [
          {
            id: "settled-history",
            kind: "user-message",
            content: "Settled history body",
            attachment_count: 0,
            truncated: false,
          },
        ],
        warnings: [],
      },
    } as unknown as ReturnType<typeof useSession>;
    view.rerender(
      <NewSessionEntryContext.Provider value={{ onContinueInNewSession }}>
        <SessionReader />
      </NewSessionEntryContext.Provider>,
    );
    expect(view.container.querySelector("[data-session-preservation-root]")).toBeNull();
    expect(screen.getByText("Settled history body")).toBeVisible();
  });

  it("keeps non-AGY unknown sessions on their existing surface", () => {
    state = {
      ...state,
      current: { ...state.current!, agent: "codex" },
    } as unknown as ReturnType<typeof useSession>;
    const view = render(
      <NewSessionEntryContext.Provider value={{ onContinueInNewSession: vi.fn() }}>
        <SessionReader />
      </NewSessionEntryContext.Provider>,
    );
    expect(view.container.querySelector("[data-session-preservation-root]")).toBeNull();
  });

  it.each([
    "unknown-unproven",
    "unknown-fenced",
    "observed-but-unsettled",
    "awaiting-explicit-action",
    "manual-hold",
  ] as const)("projects the real reader into the %s preservation state", (preservationState) => {
    state = {
      ...state,
      live: {
        ...state.live,
        status: "outcome-unknown",
        preservationState,
      },
    } as unknown as ReturnType<typeof useSession>;
    const view = render(
      <NewSessionEntryContext.Provider value={{ onContinueInNewSession: vi.fn() }}>
        <SessionReader />
      </NewSessionEntryContext.Provider>,
    );
    expect(
      view.container.querySelector(
        `[data-session-preservation-root][data-session-preservation-state="${preservationState}"]`,
      ),
    ).not.toBeNull();
  });

  it("consumes the bridged worker_dispatch preservation payload instead of editor text", () => {
    state = {
      ...state,
      current: { ...state.current!, agent: "antigravity" },
      selectedOutcomes: [],
      message: "Unsaved editor text",
      live: { ...state.live, status: "idle", preservationState: undefined },
      page: {
        events: [
          {
            id: "worker-dispatch",
            kind: "tool-summary",
            content: "",
            attachment_count: 0,
            truncated: false,
            worker_dispatch: {
              dispatchId: "bridged-request",
              requestId: "bridged-request",
              direction: "sent",
              source: "worker-send",
              operation: "send",
              peer: { label: "Worker" },
              status: "unknown",
              preservationState: "unknown-unproven",
              unknownSince: 1700000000000,
              evidenceVersion: "ledger-v3",
              draftProjection: { text: "Persisted sent draft", items: [] },
              explicitNewIntentAvailable: true,
            },
          },
        ],
        warnings: [],
      },
    } as unknown as ReturnType<typeof useSession>;
    const onContinueInNewSession = vi.fn();
    const view = render(
      <NewSessionEntryContext.Provider value={{ onContinueInNewSession }}>
        <SessionReader />
      </NewSessionEntryContext.Provider>,
    );
    expect(view.container.querySelector("[data-session-preservation-root]")).not.toBeNull();
    expect(screen.getByText("Persisted sent draft")).toBeVisible();
    expect(screen.queryByText("Unsaved editor text")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "I understand it may run twice" }));
    fireEvent.click(screen.getByRole("button", { name: "Send as a new request" }));
    expect(onContinueInNewSession.mock.calls[0]?.[1]).toBe("bridged-request");
  });

  it("only carries structured draft items when the original request custody matches", () => {
    const file = new File(["image"], "shot.png", { type: "image/png" });
    const reference = {
      reference: {
        sessionId: "first",
        recordId: "notes",
        chunkId: "chunk",
        sourceRevision: "rev-1",
        start: 0,
        end: 5,
        contentHash: "hash",
      },
      title: "notes",
      agent: "antigravity",
      kind: "user",
      toolName: null,
      content: "notes.md",
    };
    state = {
      ...state,
      current: { ...state.current!, agent: "antigravity" },
      selectedOutcomes: [],
      page: {
        events: [
          {
            id: "worker-dispatch",
            kind: "tool-summary",
            content: "",
            attachment_count: 0,
            truncated: false,
            worker_dispatch: {
              dispatchId: "structured-request",
              requestId: "structured-request",
              direction: "sent",
              source: "worker-send",
              operation: "send",
              peer: { label: "Worker" },
              status: "unknown",
              preservationState: "awaiting-explicit-action",
              draftProjection: {
                text: "Original structured draft",
                items: [
                  { id: "shot", label: "shot.png", kind: "attachment", mime: "image/png", size: 5 },
                  { id: "notes", label: "notes.md", kind: "reference", hash: "hash" },
                ],
              },
              explicitNewIntentAvailable: true,
            },
          },
        ],
        warnings: [],
      },
      pendingSend: { sessionId: "first", requestId: "structured-request", attachmentFiles: [file] },
      historyReferences: [reference],
      message: "Different editor text",
      live: { ...state.live, status: "idle", preservationState: undefined },
    } as unknown as ReturnType<typeof useSession>;
    const onContinueInNewSession = vi.fn();
    const view = render(
      <NewSessionEntryContext.Provider value={{ onContinueInNewSession }}>
        <SessionReader />
      </NewSessionEntryContext.Provider>,
    );
    fireEvent.click(screen.getByRole("checkbox", { name: "I understand it may run twice" }));
    fireEvent.click(screen.getByRole("button", { name: "Send as a new request" }));
    expect(onContinueInNewSession).toHaveBeenCalledWith(
      { text: "Original structured draft", files: [file], references: [reference] },
      "structured-request",
    );
    view.unmount();
  });

  it("keeps unmatched structured items copy-only instead of dropping them into a new request", () => {
    state = {
      ...state,
      current: { ...state.current!, agent: "antigravity" },
      selectedOutcomes: [],
      live: { ...state.live, status: "idle", preservationState: undefined },
      page: {
        events: [
          {
            id: "worker-dispatch",
            kind: "tool-summary",
            content: "",
            attachment_count: 0,
            truncated: false,
            worker_dispatch: {
              dispatchId: "unmatched-request",
              requestId: "unmatched-request",
              direction: "sent",
              source: "worker-send",
              operation: "send",
              peer: { label: "Worker" },
              status: "unknown",
              preservationState: "awaiting-explicit-action",
              draftProjection: {
                text: "Attachment-bearing draft",
                items: [{ id: "shot", label: "shot.png", kind: "attachment", mime: "image/png" }],
              },
              explicitNewIntentAvailable: true,
            },
          },
        ],
        warnings: [],
      },
    } as unknown as ReturnType<typeof useSession>;
    const view = render(
      <NewSessionEntryContext.Provider value={{ onContinueInNewSession: vi.fn() }}>
        <SessionReader />
      </NewSessionEntryContext.Provider>,
    );
    expect(screen.getByText("Attachment-bearing draft")).toBeVisible();
    expect(view.container.querySelector("[data-session-preservation-copy-only]")).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Send as a new request" })).not.toBeInTheDocument();
    view.unmount();
  });

  it("binds the card to the selected send request instead of the last queue or steer record", () => {
    state = {
      ...state,
      current: { ...state.current!, agent: "antigravity" },
      selectedOutcomes: [{ sessionId: "first", kind: "send", requestId: "send-request" }],
      live: { ...state.live, status: "idle", preservationState: undefined },
      page: {
        events: [
          {
            id: "send-unknown",
            kind: "tool-summary",
            content: "",
            attachment_count: 0,
            truncated: false,
            worker_dispatch: {
              dispatchId: "send-request",
              requestId: "send-request",
              direction: "sent",
              source: "worker-send",
              operation: "send",
              peer: { label: "Worker" },
              status: "unknown",
              preservationState: "unknown-unproven",
              draftProjection: { text: "Send draft", items: [] },
              explicitNewIntentAvailable: true,
            },
          },
          {
            id: "queue-unknown",
            kind: "tool-summary",
            content: "",
            attachment_count: 0,
            truncated: false,
            worker_dispatch: {
              dispatchId: "queue-request",
              requestId: "queue-request",
              direction: "sent",
              source: "worker-send",
              operation: "queue-add",
              peer: { label: "Worker" },
              status: "unknown",
              preservationState: "unknown-unproven",
              draftProjection: { text: "Queue draft", items: [] },
              explicitNewIntentAvailable: true,
            },
          },
        ],
        warnings: [],
      },
    } as unknown as ReturnType<typeof useSession>;
    const view = render(
      <NewSessionEntryContext.Provider value={{ onContinueInNewSession: vi.fn() }}>
        <SessionReader />
      </NewSessionEntryContext.Provider>,
    );
    expect(screen.getByText("Send draft")).toBeVisible();
    expect(screen.queryByText("Queue draft")).not.toBeInTheDocument();
    view.unmount();
  });
});
