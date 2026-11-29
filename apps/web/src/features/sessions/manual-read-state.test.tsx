import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConversationReadState, ConversationSessionSummary } from "@agentkib/web-client";
import { SessionRowMenu } from "@/features/conversation/features/catalog/session-row-menu";
import { useSession } from "@/features/conversation/web-session-context";
import { sessionCopyForSurface } from "@/features/conversation/session-copy";

vi.mock("@/features/conversation/web-session-context", () => ({
  useSession: vi.fn(),
}));

const copy = sessionCopyForSurface("zh-CN", "web");
const client = {
  sessionCapabilities: vi.fn(),
  access: vi.fn(),
  live: vi.fn(),
  sessionAction: vi.fn(),
  markReadState: vi.fn(),
};
const context = {
  client,
  locale: "zh-CN" as const,
  refresh: vi.fn(),
  dropDeletedSession: vi.fn(),
  applySessionReadState: vi.fn(),
  access: {
    status: "approved" as const,
    bootId: "boot",
    csrfToken: "csrf",
    protocolVersion: 2,
    readStateVersion: 1 as const,
    readStateMarkVersion: 1 as const,
    device: { id: "d1", name: "Browser", organize: true },
  },
  error: false,
};

const makeReadState = (overrides: Partial<ConversationReadState> = {}): ConversationReadState => ({
  source: "agentkib",
  status: "unread",
  freshness: "current",
  version: "agentkib:v1",
  firstUnread: { type: "result", resultId: "res-1", turnId: "t1" },
  latestResult: {
    id: "res-1",
    turnId: "t1",
    itemId: "i1",
    outcome: "completed",
    completedAt: "2026-11-28T00:00:00Z",
  },
  ...overrides,
});

const summary = (
  agent: ConversationSessionSummary["agent"],
  readState?: ConversationReadState,
): ConversationSessionSummary => ({
  id: "s-1",
  agent,
  title: "网页会话",
  workspace_id: "ws-1",
  archived: false,
  sidechain: false,
  availability: "readable",
  readState,
});

beforeEach(() => {
  for (const mock of [
    ...Object.values(client),
    context.refresh,
    context.dropDeletedSession,
    context.applySessionReadState,
  ])
    mock.mockReset();
  client.sessionCapabilities.mockResolvedValue({ sessionId: "s-1", features: {} });
  vi.mocked(useSession).mockReturnValue(context as unknown as ReturnType<typeof useSession>);
});
afterEach(cleanup);

describe("Web session row manual read-state marking", () => {
  it("submits markReadState for unread -> read and updates the row immediately", async () => {
    const next = makeReadState({ status: "read", version: "agentkib:v2", firstUnread: null });
    client.markReadState.mockResolvedValueOnce({ readState: next, acknowledged: true });

    render(<SessionRowMenu session={summary("claude-code", makeReadState())} sidebar />);
    fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));

    const item = screen.getByRole("menuitem", { name: "标为已读" });
    expect(item).not.toHaveAttribute("aria-disabled");
    expect(item).not.toHaveAttribute("title");
    fireEvent.click(item);

    await waitFor(() =>
      expect(client.markReadState).toHaveBeenCalledExactlyOnceWith(
        "s-1",
        "agentkib:v1",
        "res-1",
        "read",
      ),
    );
    expect(context.applySessionReadState).toHaveBeenCalledExactlyOnceWith("s-1", next);
    expect(context.refresh).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("shows disabled 标为未读 / 标为已读 without hover reason when status is unknown or version missing", () => {
    render(
      <SessionRowMenu
        session={summary("devin", makeReadState({ status: "unknown", version: null }))}
        sidebar
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));
    const item = screen.getByRole("menuitem", { name: "标为已读" });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).not.toHaveAttribute("title");
  });

  it("hides manual read-state menu item when host omits readStateMarkVersion", () => {
    vi.mocked(useSession).mockReturnValue({
      ...context,
      access: { ...context.access, readStateMarkVersion: undefined },
    } as unknown as ReturnType<typeof useSession>);

    render(<SessionRowMenu session={summary("codex", makeReadState())} sidebar />);
    fireEvent.click(screen.getByRole("button", { name: copy.rowMenu }));
    expect(screen.queryByRole("menuitem", { name: /标为已读|标为未读/ })).toBeNull();
  });
});
