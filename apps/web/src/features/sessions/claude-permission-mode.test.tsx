import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Access, Live, LivePermission } from "@agentkib/web-client";
import { WebApplication } from "@/router";
import { TestSseConnection } from "@/sse-test-fixture";

// Live fixtures are hand-built: they mimic the projected shape and contain no real session data.
type ModeCase = { name: string; permission?: LivePermission };
const cases: ModeCase[] = [
  { name: "default", permission: { mode: "default" } },
  { name: "plan", permission: { mode: "plan" } },
  { name: "acceptEdits", permission: { mode: "acceptEdits" } },
  { name: "auto", permission: { mode: "auto" } },
  { name: "dontAsk", permission: { mode: "dontAsk" } },
  { name: "bypassPermissions", permission: { mode: "bypassPermissions" } },
  { name: "unknown", permission: { mode: null } },
  { name: "unknown with the version hint", permission: { mode: null, possiblyAuto: true } },
  { name: "no permission field" },
  { name: "a previously observed auto mode", permission: { mode: "auto", previous: true } },
];

const FORBIDDEN_NOTICE_TEXT =
  /auto[:：]|dontAsk[:：]|don't-ask|分类器审批|分類器審批|分類器核准|classifier approves|不弹出审批|不彈出審批|不彈出核准|no approval prompts|权限模式未确认|權限模式未確認|Mode unconfirmed|権限モード未確認|権限チェックを省略/i;

class ClaudeConnection extends TestSseConnection {
  static instances: ClaudeConnection[] = [];
  private seq = 0;

  constructor(signal: AbortSignal | null | undefined, initial: () => Live) {
    super(signal);
    ClaudeConnection.instances.push(this);
    queueMicrotask(() => {
      if (!this.closed) this.sessionEvent("snapshot", { live: initial() });
    });
  }

  sessionEvent(type: string, payload: unknown) {
    this.seq++;
    this.emit("session-event", {
      protocolVersion: 2,
      subscriptionId: "claude-stream",
      sessionId: "session",
      runtimeBootId: "runtime",
      epoch: "claude",
      seq: this.seq,
      cursor: `claude-${this.seq}`,
      type,
      payload,
    });
  }
}

function createHost(permission?: LivePermission) {
  const access: Access = {
    status: "approved",
    protocolVersion: 2,
    csrfToken: "csrf",
    bootId: "boot",
    experimentalEnabled: true,
    device: {
      id: "browser",
      name: "Phone",
      accessMode: "full",
      send: true,
      approve: true,
      manage: true,
      advancedControl: true,
      organize: true,
      settings: true,
      files: true,
      attachments: true,
    },
  };
  const live = {
    sessionId: "session",
    status: "idle",
    revision: 1,
    executionMode: "claude-managed",
    cliVersion: "2.1.296 (Claude Code)",
    sendEnabled: true,
    approvals: [],
    questions: [],
    ...(permission ? { permission } : {}),
  } as Live;
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const path = url.pathname.replace("/api/web/v1/", "");
    if (path === "stream")
      return url.searchParams.has("sessionId")
        ? new ClaudeConnection(init?.signal, () => live).response
        : new TestSseConnection(init?.signal).response;
    if (path === "access") return Response.json(access);
    if (path === "catalog")
      return Response.json({
        indexEnabled: true,
        workspaces: [{ id: "workspace", name: "Project", path: "/project" }],
        sessions: [
          {
            id: "session",
            workspace_id: "workspace",
            agent: "claude-code",
            title: "Claude permission session",
            availability: "readable",
            archived: false,
            sidechain: false,
          },
        ],
      });
    if (path === "events")
      return Response.json({
        events: [
          {
            id: "reply",
            kind: "agent-message",
            content: "Claude history",
            attachment_count: 0,
            truncated: false,
          },
        ],
        warnings: [],
      });
    if (path === "live") return Response.json(live);
    if (path === "managed/capabilities")
      return Response.json({ sessionId: "session", features: { send: { available: true } } });
    return Response.json({});
  });
  vi.stubGlobal("fetch", fetcher);
  return { live, fetcher };
}

async function openSession() {
  render(<WebApplication />);
  fireEvent.click(await screen.findByRole("button", { name: /Claude permission session/ }));
  await screen.findByText("Claude history");
}

function expectNoPermissionNoticeBanner() {
  for (const status of screen.queryAllByRole("status")) {
    expect(status.textContent ?? "").not.toMatch(FORBIDDEN_NOTICE_TEXT);
    expect(status.textContent ?? "").not.toContain("跳过权限检查");
  }
  expect(screen.queryByText(FORBIDDEN_NOTICE_TEXT)).toBeNull();
}

describe("Web Claude session composer permission modes", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.stubGlobal("scrollTo", vi.fn());
  });
  afterEach(() => {
    cleanup();
    ClaudeConnection.instances = [];
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(cases)(
    "renders no permission notice bar above the composer for $name",
    async ({ permission }) => {
      createHost(permission);
      await openSession();
      await act(async () => {});
      expectNoPermissionNoticeBanner();
    },
  );

  it("never shows a permission notice bar across live permission mode transitions", async () => {
    createHost({ mode: null, possiblyAuto: true });
    await openSession();
    const stream = ClaudeConnection.instances.find((source) => !source.closed)!;
    await act(async () => {});
    expectNoPermissionNoticeBanner();

    const patches: LivePermission[] = [
      { mode: "auto" },
      { mode: "bypassPermissions" },
      { mode: "default" },
      { mode: "dontAsk", previous: true },
      { mode: null },
    ];
    for (const [index, permission] of patches.entries()) {
      act(() => stream.sessionEvent("state", { revision: index + 2, permission }));
      await act(async () => {});
      expectNoPermissionNoticeBanner();
    }
  });
});
