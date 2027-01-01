// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { render } from "@/features/conversation/web-reader-test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dictionaries } from "../../i18n";
const conversationWords = (locale: keyof typeof dictionaries) => dictionaries[locale];
import { SessionReader } from "./web-session-reader";
import { useSession } from "../../web-session-context";
import { useState } from "react";
import { Button } from "@agentkib/ui/button";
import {
  contextUsageCopyForSurface,
  SessionActivitiesProvider,
  SessionActivityButton,
  SessionPanelsContext,
  webLayoutCopy,
} from "@agentkib/session-ui";
import { WebClient, type ArtifactEntry } from "@agentkib/web-client";

vi.mock("../../web-session-context", () => ({ useSession: vi.fn() }));
vi.mock("../../web-session-navigation", () => ({ useSessionNavigate: () => vi.fn() }));
vi.mock("./web-session-operations", () => ({ WebSessionOperations: () => null }));

type Session = ReturnType<typeof useSession>;
let state: Session;
let viewportHeight: number;
let contentHeight: number;
let frameId: number;
let frames: Map<number, FrameRequestCallback>;
let positions: WeakMap<Element, number>;

const manualPause = { role: "lead", workers: 1, paused: true, reason: "user-paused" } as const;
const displayedResumeGuard = {
  version: 1,
  pauseId: "11111111-1111-4111-8111-111111111111",
  context: "a".repeat(64),
} as const;
const delegationStatus = (sessionId: string) => ({
  capable: true,
  resumeGuardVersion: 1,
  lead: {
    ...manualPause,
    sessionId,
    workers: [{ sessionId: "worker", name: "Worker already assigned" }],
    scope: { workspaceIds: [] },
    resumeGuard: displayedResumeGuard,
  },
});

const item = (id: string, content: string, kind = "agent-message") => ({
  id,
  kind,
  content,
  attachment_count: 0,
  truncated: false,
});

function flushFrames() {
  act(() => {
    for (let round = 0; frames.size && round < 20; round++) {
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback(0);
    }
  });
  expect(frames.size).toBe(0);
}

function reader() {
  const view = render(<SessionReader />);
  const viewport = view.container.querySelector<HTMLElement>("section.reader-scroll")!;
  flushFrames();
  return { ...view, viewport, update: () => view.rerender(<SessionReader />) };
}

beforeEach(() => {
  viewportHeight = 400;
  contentHeight = 1000;
  frameId = 0;
  frames = new Map();
  positions = new WeakMap();
  vi.stubGlobal(
    "requestAnimationFrame",
    vi.fn((callback: FrameRequestCallback) => {
      frames.set(++frameId, callback);
      return frameId;
    }),
  );
  vi.stubGlobal(
    "cancelAnimationFrame",
    vi.fn((id: number) => frames.delete(id)),
  );
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(function (this: Element) {
    return this.classList.contains("reader-scroll") ? viewportHeight : 0;
  });
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(function (this: Element) {
    return this.classList.contains("reader-scroll") ? contentHeight : 0;
  });
  vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) {
    return positions.get(this) ?? 0;
  });
  vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (
    this: Element,
    next: number,
  ) {
    positions.set(this, Math.max(0, Math.min(next, contentHeight - viewportHeight)));
  });
  state = {
    selected: "session",
    current: { id: "session", agent: "codex" },
    locale: "en-US",
    t: conversationWords("en-US"),
    access: { protocolVersion: 2, experimentalEnabled: false },
    page: { events: [item("initial", "Earlier reply")], warnings: [], next_cursor: null },
    live: { sessionId: "session", status: "idle", revision: 1, sendEnabled: true, approvals: [] },
    liveContentVersion: 1,
    online: true,
    controlReady: true,
    busy: false,
    canSend: false,
    canStop: false,
    message: "Saved draft",
    client: { projectAgent: vi.fn(), manageProjectAgent: vi.fn() },
    setMessage: vi.fn(),
    scroll: { current: null },
    setModal: vi.fn(),
    control: vi.fn(),
    earlier: vi.fn(),
  } as unknown as Session;
  vi.mocked(useSession).mockImplementation(() => state);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("uses the same reader status slot for execution and compaction", () => {
  state = { ...state, live: { ...state.live!, status: "running", turnId: "turn-1" } };
  const view = reader();
  const status = () => view.viewport.querySelector("[data-session-turn-status]");
  expect(status()).toHaveAttribute("data-session-turn-status", "running");
  state = { ...state, live: { ...state.live!, activity: "compacting" } };
  view.update();
  const copy = contextUsageCopyForSurface("en-US", "web");
  expect(screen.getAllByText(copy.compacting)).toHaveLength(1);
  expect(status()).toHaveAttribute("data-session-turn-status", "compacting");

  state = { ...state, online: false };
  view.update();
  expect(status()).toBeNull();
});

it("says the connection is lost in Slot A after two seconds and clears on return", () => {
  vi.useFakeTimers();
  try {
    const view = reader();
    const lost = webLayoutCopy["en-US"].connectionLost;
    expect(screen.queryByText(lost)).toBeNull();
    state = { ...state, online: false };
    view.update();
    expect(screen.queryByText(lost)).toBeNull();
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.getByText(lost)).toBeVisible();
    // Fixed above the transcript, not scrolled with it.
    expect(view.viewport.contains(screen.getByText(lost))).toBe(false);
    state = { ...state, online: true };
    view.update();
    expect(screen.queryByText(lost)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a paused delegation's resume and failure per session, and shows only the lost connection when both apply", async () => {
  let fail!: (error: Error) => void;
  const manageProjectAgent = vi.fn(
    () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
  );
  const base = {
    ...state,
    access: {
      ...state.access!,
      status: "approved",
      projectAgentResumeGuardVersion: 1,
      device: {
        id: "browser",
        name: "Browser",
        accessMode: "full",
        send: true,
        manage: true,
        advancedControl: true,
      },
    },
    client: {
      manageProjectAgent,
      projectAgent: vi.fn(async (sessionId: string) => delegationStatus(sessionId)),
    },
    refresh: vi.fn(async () => undefined),
  } as unknown as Session;
  const select = (id: string) =>
    ({
      ...base,
      selected: id,
      current: { id, agent: "codex", orchestration: manualPause },
      live: { ...state.live!, sessionId: id },
    }) as unknown as Session;
  state = select("a");
  const view = reader();
  const resume = () => screen.getByRole("button", { name: /Resume delegation|恢复委派/ });
  await act(async () => {});
  expect(resume()).toBeEnabled();
  await act(async () => fireEvent.click(resume()));
  expect(manageProjectAgent).toHaveBeenCalledExactlyOnceWith({
    sessionId: "a",
    operation: "resume-if-paused",
    expectedPauseId: displayedResumeGuard.pauseId,
    expectedContext: displayedResumeGuard.context,
  });

  // A's request is still in flight: B's resume is not busy.
  state = select("b");
  await act(async () => view.update());
  expect(resume()).toBeEnabled();

  const slotText = () =>
    view.container.querySelector('[data-session-status-slot="A"]')?.textContent ?? "";
  const bText = slotText();
  await act(async () => fail(new Error("refused")));
  // A's failure does not show on B.
  expect(slotText()).toBe(bText);
  state = select("a");
  await act(async () => view.update());
  expect(resume()).toBeDisabled();
  // Back on A, the failure belongs to A: the slot says more than B's.
  expect(slotText().length).toBeGreaterThan(bText.length);

  // A lost connection outranks the paused delegation in Slot A.
  vi.useFakeTimers();
  try {
    state = { ...select("a"), online: true } as Session;
    view.update();
    state = { ...select("a"), online: false } as Session;
    view.update();
    act(() => vi.advanceTimersByTime(2000));
    expect(screen.getByText(webLayoutCopy["en-US"].connectionLost)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Resume delegation|恢复委派/ })).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("shows the verified Devin quota pause without a resume shortcut", () => {
  state = {
    ...state,
    current: {
      id: state.selected,
      agent: "devin",
      orchestration: { role: "lead", workers: 1, paused: true, reason: "usage-limit" },
    } as Session["current"],
    live: { ...state.live!, sessionId: state.selected, executionMode: "devin-print" },
    access: {
      ...state.access!,
      device: {
        id: "browser",
        name: "Browser",
        accessMode: "full",
        send: true,
        manage: true,
        advancedControl: true,
      },
    } as Session["access"],
  };
  reader();
  expect(screen.getByText("Delegation paused")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Resume delegation" })).not.toBeInTheDocument();
});

it.each(["send", "advancedControl"] as const)(
  "requires the %s grant to resume from the reader",
  (missing) => {
    state = {
      ...state,
      current: {
        id: state.selected,
        agent: "codex",
        orchestration: { role: "lead", workers: 1, paused: true, reason: "user-paused" },
      } as Session["current"],
      access: {
        ...state.access!,
        device: {
          id: "browser",
          name: "Browser",
          accessMode: "full",
          send: true,
          manage: true,
          advancedControl: true,
          [missing]: false,
        },
      } as Session["access"],
    };
    reader();
    expect(screen.getByRole("button", { name: "Resume delegation" })).toBeDisabled();
  },
);

it("discards a pending resume check after the session changes and returns", async () => {
  let resolveStatus!: (status: ReturnType<typeof delegationStatus>) => void;
  const status = new Promise<ReturnType<typeof delegationStatus>>((resolve) => {
    resolveStatus = resolve;
  });
  const projectAgent = vi
    .fn(async (id: string) => delegationStatus(id))
    .mockImplementationOnce(async (id) => delegationStatus(id))
    .mockImplementationOnce(() => status);
  const manageProjectAgent = vi.fn();
  const base = {
    ...state,
    access: {
      ...state.access!,
      status: "approved",
      projectAgentResumeGuardVersion: 1,
      device: {
        id: "browser",
        accessMode: "full",
        send: true,
        manage: true,
        advancedControl: true,
      },
    },
    client: { projectAgent, manageProjectAgent },
    refresh: vi.fn(),
  } as unknown as Session;
  const select = (id: string): Session => ({
    ...base,
    selected: id,
    current: { ...base.current!, id, orchestration: manualPause },
  });
  state = select("before");
  const view = reader();
  await act(async () => {});
  expect(screen.getByRole("button", { name: "Resume delegation" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Resume delegation" }));
  expect(projectAgent.mock.calls).toEqual([["before"], ["before"]]);
  state = select("away");
  view.update();
  state = select("before");
  view.update();
  await act(async () => resolveStatus(delegationStatus("before")));
  expect(manageProjectAgent).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Resume delegation" })).toBeEnabled();
});

it("keeps a legacy paired host's manual pause visible and offers an upgrade instead of a write", async () => {
  const projectAgent = vi.fn(async (sessionId: string) => ({
    capable: true,
    lead: { ...manualPause, sessionId },
  }));
  const manageProjectAgent = vi.fn();
  state = {
    ...state,
    current: { id: state.selected, agent: "codex", orchestration: manualPause },
    access: {
      ...state.access!,
      status: "approved",
      device: {
        id: "browser",
        accessMode: "full",
        send: true,
        manage: true,
        advancedControl: true,
      },
    },
    client: { projectAgent, manageProjectAgent },
  } as unknown as Session;
  reader();
  expect(screen.queryByRole("button", { name: "Resume delegation" })).toBeNull();
  expect(
    await screen.findByText("Update AgentKib on the host to resume delegation here."),
  ).toBeVisible();
  expect(screen.getByText("Delegation paused")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Resume delegation" })).toBeNull();
  expect(manageProjectAgent).not.toHaveBeenCalled();
});

it("shows the return-to-bottom control on Web before new output arrives", () => {
  const view = reader();
  fireEvent.wheel(view.viewport, { deltaY: -200 });
  view.viewport.scrollTop = 200;
  fireEvent.scroll(view.viewport);

  const jump = screen.getByRole("button", { name: webLayoutCopy["en-US"].jumpToLatest });
  expect(jump).toHaveAttribute("aria-label", webLayoutCopy["en-US"].jumpToLatest);
  expect(jump).toHaveTextContent("");
  fireEvent.click(jump);
  flushFrames();
  expect(view.viewport.scrollTop).toBe(600);
  expect(jump).not.toBeInTheDocument();
});

it("prevents the resizable conversation wrapper from adding a second vertical scrollbar", () => {
  const view = reader();
  const panel = view.container.querySelector<HTMLElement>('[id="conversation"]');
  expect(panel?.firstElementChild).toHaveClass("overflow-hidden!");
  const composer = view.container.querySelector<HTMLElement>(".reader-composer");
  expect(composer).toBeInTheDocument();
  expect(view.viewport).not.toContainElement(composer);
});

it.each([760, 840])(
  "keeps activities in the conversation and restores the previous file at %ipx",
  async (width) => {
    vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(function (this: Element) {
      return this.id === "conversation" ? width : 0;
    });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(min-width: 1280px)",
      addEventListener() {},
      removeEventListener() {},
    }));
    const output = {
      id: "activity-output",
      name: "activity.txt",
      kind: "file",
      mime: "text/plain",
      size: 10,
      modifiedAt: "2026-12-01T00:00:00Z",
      revision: "activity-1",
      previewKind: "text",
    } satisfies ArtifactEntry;
    const referenced = { ...output, id: "reference", name: "report.txt", revision: "report-1" };
    const client = new WebClient();
    const request = vi.spyOn(client, "request").mockImplementation(async (path) => {
      if (path === "files/workspaces")
        return { workspaces: [{ id: "workspace", name: "Project" }] };
      if (path.startsWith("artifacts/resolve?")) return { artifact: referenced };
      if (path.startsWith("artifacts?")) return { artifacts: [output] };
      if (path.startsWith("files/text?"))
        return {
          text: path.includes("artifactId=reference") ? "Referenced file" : "Activity file",
        };
      throw new Error(`Unexpected request: ${path}`);
    });
    state = {
      ...state,
      client,
      access: {
        ...state.access!,
        status: "approved",
        device: { ...state.access?.device, files: true },
      },
      current: { ...state.current!, availability: "readable", workspace_id: "workspace" },
      page: { ...state.page!, events: [item("path", "Report: \`src/report.txt\`")] },
    } as Session;
    function ReaderWithPanels() {
      const [filesOpen, setFilesOpen] = useState(false);
      return (
        <SessionActivitiesProvider session={state}>
          <SessionPanelsContext
            value={{ filesOpen, setFilesOpen, actionsOpen: false, setActionsOpen: vi.fn() }}
          >
            <SessionActivityButton
              Button={Button}
              sessionId={state.selected}
              locale={state.locale}
            />
            <SessionReader />
          </SessionPanelsContext>
        </SessionActivitiesProvider>
      );
    }

    render(<ReaderWithPanels />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "src/report.txt" }));
    });
    expect(screen.getByText("Referenced file")).toBeVisible();
    request.mockClear();
    const toggle = screen.getByRole("button", { name: "Session activities" });
    if (width === 760) fireEvent.click(toggle);
    const list = screen.getByRole(width === 760 ? "dialog" : "complementary", {
      name: "Session activities",
    });
    expect(document.getElementById("conversation")).toContainElement(list);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "activity.txt" }));
    });
    expect(screen.getByText("Activity file")).toBeVisible();
    if (width === 760) {
      expect(list).not.toBeInTheDocument();
      fireEvent.click(toggle);
      fireEvent.keyDown(screen.getByRole("dialog", { name: "Session activities" }), {
        key: "Escape",
      });
      expect(toggle).toHaveFocus();
      expect(screen.queryByRole("dialog", { name: "Session activities" })).toBeNull();
      expect(screen.getByText("Activity file")).toBeVisible();
    } else
      expect(screen.getByRole("button", { name: "activity.txt" })).toHaveAttribute(
        "aria-current",
        "true",
      );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
    });
    expect(screen.getByText("Referenced file")).toBeVisible();
    if (width === 840)
      expect(screen.getByRole("button", { name: "activity.txt" })).not.toHaveAttribute(
        "aria-current",
      );
    expect(
      request.mock.calls.filter(([path]) =>
        /^(artifacts\/resolve|files\/text.*artifactId=reference)/.test(path),
      ),
    ).toHaveLength(0);
  },
);
