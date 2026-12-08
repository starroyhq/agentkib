import { expect, it, vi } from "vitest";
import type { HomeSession } from "@agentkib/session-catalog";
import { DesktopProjectAgentNotices } from "./desktop-project-agent-notices";
import { LEAD_REPORT_TIMEOUT_MS } from "./lead-report-wait";
import { DesktopSessionNotifier } from "./desktop-session-notifier";

const session = (status: string, extra: Partial<HomeSession> = {}): HomeSession => ({
  id: "session",
  title: "  Workspace conversation\n ",
  notificationTitle: "  Workspace conversation\n ",
  workspace_id: "work",
  agent: "codex",
  availability: "readable",
  updated_at: "2026-11-28T10:00:00Z",
  continuation: { status },
  ...extra,
});

function result(id: string, status = "unread", freshness = "current") {
  return {
    status,
    freshness,
    latestResult: { id, outcome: "completed" },
    firstUnread: status === "unread" ? { type: "result" } : null,
  };
}

function fixture() {
  const platform = {
    show: vi.fn(
      async (
        _notice: { title: string; body: string; sessionId: string; silent: boolean },
        valid?: () => boolean | Promise<boolean>,
      ) => valid?.() ?? true,
    ),
    dismiss: vi.fn(async (_id: string) => {}),
  };
  const state = {
    enabled: true,
    permitted: true,
    watching: undefined as string | undefined,
    deliver: true,
    workerResults: false,
  };
  const workerStatus = vi.fn(async (_ids: readonly string[], _kind: string) => ({
    worker: false,
    delegated: false,
  }));
  const notifier = new DesktopSessionNotifier({
    platform,
    enabled: () => state.enabled,
    permitted: () => state.permitted,
    delivery: () => state.deliver,
    workerResults: () => state.workerResults,
    workerStatus,
    isViewing: (id) => id === state.watching,
    silent: () => true,
    locale: () => "zh-CN",
  });
  return { notifier, platform, state, workerStatus };
}

it("delivers an automatic-turn advisory once for each new milestone", async () => {
  const { notifier, platform } = fixture();
  const lead = (turns?: number) =>
    session("running", {
      orchestration: {
        role: "lead",
        paused: false,
        ...(turns && {
          autoTurnWarning: { id: `milestone-${turns}`, turns, reason: "auto-turn-milestone" },
        }),
      },
    });
  await notifier.update([lead()]);
  await notifier.update([lead(25)]);
  await notifier.update([lead(25)]);
  await notifier.update([lead(50)]);
  expect(platform.show.mock.calls.map(([notice]) => notice.body)).toEqual([
    "已自动运行 25 轮，委派继续。",
    "已自动运行 50 轮，委派继续。",
  ]);
});

it("suppresses delivery for the displayed conversation and uses a minimal card elsewhere", async () => {
  const { notifier, platform, state } = fixture();
  state.watching = "session";
  notifier.update([session("running")]);
  notifier.update([session("awaiting-approval")]);
  await notifier.observeInteractions("session", { approval: ["a"] });
  expect(platform.show).not.toHaveBeenCalled();
  state.watching = "another-session";
  notifier.update([session("running")]);
  notifier.update([session("waiting-input")]);
  await notifier.observeInteractions("session", { question: ["q"] });
  expect(platform.show.mock.calls[0]?.[0]).toEqual({
    sessionId: "session",
    title: "Workspace conversation",
    body: "等待回答",
    silent: true,
  });
  notifier.update([session("waiting-input")]);
  await notifier.observeInteractions("session", { question: ["q"] });
  expect(platform.show).toHaveBeenCalledOnce();
});

it("dismisses confirmed interaction clearance and retains the card when evidence is missing", async () => {
  const { notifier, platform } = fixture();
  notifier.update([session("running")]);
  notifier.update([session("awaiting-approval")]);
  await notifier.observeInteractions("session", { approval: ["a"] });
  expect(platform.show).toHaveBeenCalledOnce();
  notifier.update(undefined);
  notifier.update([session("unavailable")]);
  notifier.update([
    session("idle", { continuation: { status: "idle", reason: "control-outcome-unconfirmed" } }),
  ]);
  expect(platform.dismiss).not.toHaveBeenCalled();
  await notifier.update([session("running")]);
  expect(platform.dismiss).not.toHaveBeenCalled();
  await notifier.observeInteractions("session", { approval: [] });
  expect(platform.dismiss).toHaveBeenCalledExactlyOnceWith("session");
});

it("keeps delivered and pending cards while permission is unconfirmed", async () => {
  const { notifier, platform, state } = fixture();
  const first = session("awaiting-approval");
  const second = session("waiting-input", { id: "another" });
  await notifier.update([first, second]);
  await notifier.observeInteractions(first.id, { approval: ["a"] });
  expect(platform.show).toHaveBeenCalledOnce();

  state.permitted = false;
  await notifier.refresh();
  await notifier.observeInteractions(second.id, { question: ["q"] });
  expect(platform.dismiss).not.toHaveBeenCalled();
  expect(platform.show).toHaveBeenCalledOnce();

  state.permitted = true;
  await notifier.refresh();
  expect(platform.show.mock.calls.map(([notice]) => notice.sessionId)).toEqual([
    first.id,
    second.id,
  ]);
});

it("waits for a fresh result, then clears only the matching acknowledgement", async () => {
  const { notifier, platform } = fixture();
  notifier.update([session("running", { readState: result("old") })]);
  notifier.update([session("idle", { readState: result("old") })]);
  notifier.update([session("idle", { readState: result("new", "unread", "stale") })]);
  await notifier.refresh();
  expect(platform.show).not.toHaveBeenCalled();
  notifier.update([session("idle", { readState: result("new"), indexedSessionId: "native" })]);
  await notifier.refresh();
  expect(platform.show.mock.calls[0]?.[0]?.body).toBe("已完成");
  notifier.acknowledge("native", "old");
  expect(platform.dismiss).not.toHaveBeenCalled();
  notifier.acknowledge("native", "new");
  expect(platform.dismiss).toHaveBeenCalledExactlyOnceWith("session");
  notifier.update([session("idle", { readState: result("new") })]);
  await notifier.refresh();
  expect(platform.show).toHaveBeenCalledOnce();
});

it("drops quiet notices and honors the desktop toggle without waiting for a phone", async () => {
  const { notifier, platform, state } = fixture();
  notifier.update([session("running")]);
  state.deliver = false;
  notifier.update([session("waiting-input")]);
  await notifier.observeInteractions("session", { question: ["q"] });
  state.deliver = true;
  notifier.refresh();
  await notifier.refresh();
  expect(platform.show).not.toHaveBeenCalled();
  notifier.update([session("running")]);
  notifier.update([session("awaiting-approval")]);
  await notifier.observeInteractions("session", { approval: ["a"] });
  expect(platform.show).toHaveBeenCalledOnce();
  state.enabled = false;
  notifier.refresh();
  expect(platform.dismiss).toHaveBeenCalledExactlyOnceWith("session");
});

it("honors verified Worker role, personal questions and the shared result opt-in", async () => {
  const { notifier, platform, state, workerStatus } = fixture();
  workerStatus.mockResolvedValue({ worker: true, delegated: false });
  notifier.update([session("running")]);
  notifier.update([session("idle", { readState: result("one") })]);
  await notifier.refresh();
  expect(platform.show).not.toHaveBeenCalled();
  workerStatus.mockResolvedValue({ worker: true, delegated: true });
  notifier.update([session("waiting-input")]);
  await notifier.observeInteractions("session", { question: ["q"] });
  expect(platform.show).not.toHaveBeenCalled();
  workerStatus.mockResolvedValue({ worker: true, delegated: false });
  notifier.refresh();
  await notifier.refresh();
  expect(platform.show.mock.calls[0]?.[0]?.body).toBe("等待回答");
  state.workerResults = true;
  await notifier.observeInteractions("session", { question: [] });
  notifier.update([session("running", { readState: result("one") })]);
  notifier.update([
    session("idle", {
      readState: { ...result("two"), latestResult: { id: "two", outcome: "failed" } },
    }),
  ]);
  await notifier.refresh();
  expect(platform.show.mock.calls[1]?.[0]?.body).toBe("失败");
});

it("drops a notice when the session is brought to the foreground during verification", async () => {
  const { notifier, platform, state, workerStatus } = fixture();
  let resolve!: (role: { worker: boolean; delegated: boolean }) => void;
  workerStatus.mockReturnValueOnce(
    new Promise((res) => {
      resolve = res;
    }),
  );
  notifier.update([session("running")]);
  notifier.update([session("awaiting-approval")]);
  const delivery = notifier.observeInteractions("session", { approval: ["a"] });
  state.watching = "session";
  notifier.refresh();
  resolve({ worker: false, delegated: false });
  await delivery;
  expect(platform.show).not.toHaveBeenCalled();
});

it("holds the lead's result while a Worker runs or reports are pending", async () => {
  const { notifier, platform } = fixture();
  const worker = session("running", {
    id: "worker",
    orchestration: { role: "worker", leadId: "session" },
  });
  notifier.update([session("running", { orchestration: { role: "lead" } }), worker]);
  const lead = session("idle", {
    orchestration: { role: "lead" },
    readState: result("lead-result"),
  });
  notifier.update([lead, worker]);
  await notifier.refresh();
  expect(platform.show).not.toHaveBeenCalled();
  notifier.update([
    { ...lead, orchestration: { role: "lead", reports: 1 } },
    { ...worker, continuation: { status: "idle" } },
  ]);
  await notifier.refresh();
  expect(platform.show).not.toHaveBeenCalled();
  notifier.update([lead, { ...worker, continuation: { status: "idle" } }]);
  await notifier.refresh();
  expect(platform.show.mock.calls[0]?.[0]?.sessionId).toBe("session");
  notifier.update([{ ...lead, readState: result("lead-result", "read") }]);
  expect(platform.dismiss).toHaveBeenCalledExactlyOnceWith("session");
});

it.each([
  ["approval", "awaiting-approval", "等待审批"],
  ["question", "waiting-input", "等待回答"],
] as const)(
  "replaces a cleared %s with the next request even when the catalog state stays the same",
  async (kind, status, body) => {
    const { notifier, platform } = fixture();
    await notifier.update([session(status)]);
    await notifier.observeInteractions("session", { [kind]: ["old"] });
    await notifier.observeInteractions("session", { [kind]: ["old", "new"] });
    expect(platform.show).toHaveBeenCalledOnce();
    expect(platform.dismiss).not.toHaveBeenCalled();

    await notifier.observeInteractions("session", { [kind]: ["new"] });
    expect(platform.dismiss).toHaveBeenCalledExactlyOnceWith("session");
    expect(platform.show.mock.calls.map(([notice]) => notice.body)).toEqual([body, body]);
    expect(platform.dismiss.mock.invocationCallOrder[0]).toBeLessThan(
      platform.show.mock.invocationCallOrder[1]!,
    );
    await notifier.observeInteractions("session", { [kind]: ["new"] });
    expect(platform.show).toHaveBeenCalledTimes(2);
  },
);

it.each([
  ["approval", "awaiting-approval", "等待审批"],
  ["question", "waiting-input", "等待回答"],
] as const)("prioritizes a new %s over a late completion snapshot", async (kind, status, body) => {
  const { notifier, platform, workerStatus } = fixture();
  let confirmRole!: (role: { worker: boolean; delegated: boolean }) => void;
  workerStatus.mockReturnValueOnce(
    new Promise((resolve) => {
      confirmRole = resolve;
    }),
  );
  await notifier.update([session("idle", { readState: result("read", "read") })]);
  const interaction = notifier.observeInteractions("session", { [kind]: ["new"] });
  const completion = notifier.update([session("idle", { readState: result("late") })]);
  confirmRole({ worker: false, delegated: false });
  await Promise.all([interaction, completion]);
  expect(platform.show.mock.calls.map(([notice]) => notice.body)).toEqual([body]);

  await notifier.update([session(status, { readState: result("late") })]);
  await notifier.observeInteractions("session", { [kind]: ["new"] });
  expect(platform.show).toHaveBeenCalledOnce();
  expect(platform.dismiss).not.toHaveBeenCalled();
});

it.each(["unread", "read"] as const)(
  "holds the %s result while a new approval is pending",
  async (readStatus) => {
    const { notifier, platform, workerStatus } = fixture();
    let confirmRole!: (role: { worker: boolean; delegated: boolean }) => void;
    workerStatus.mockReturnValueOnce(
      new Promise((resolve) => {
        confirmRole = resolve;
      }),
    );
    await notifier.update([session("idle", { readState: result("read", "read") })]);
    const completion = notifier.update([session("idle", { readState: result("late") })]);
    const interaction = notifier.observeInteractions("session", { approval: ["new"] });
    confirmRole({ worker: false, delegated: false });
    await Promise.all([interaction, completion]);
    expect(platform.show.mock.calls.map(([notice]) => notice.body)).toEqual(["等待审批"]);

    if (readStatus === "read") notifier.acknowledge("session", "late");
    expect(platform.dismiss).not.toHaveBeenCalled();
    await notifier.observeInteractions("session", { approval: [] });
    expect(platform.dismiss).toHaveBeenCalledExactlyOnceWith("session");
    expect(platform.show.mock.calls.map(([notice]) => notice.body)).toEqual(
      readStatus === "read" ? ["等待审批"] : ["等待审批", "已完成"],
    );
  },
);

it("retains the card while the transcript is temporarily unreadable", async () => {
  const { notifier, platform } = fixture();
  await notifier.update([session("awaiting-approval")]);
  await notifier.observeInteractions("session", { approval: ["a"] });
  expect(platform.show).toHaveBeenCalledOnce();

  await notifier.update([session("awaiting-approval", { availability: "metadata-only" })]);
  await notifier.observeInteractions("session", {});
  expect(platform.dismiss).not.toHaveBeenCalled();
  await notifier.update([session("awaiting-approval")]);
  await notifier.observeInteractions("session", { approval: ["a"] });
  expect(platform.show).toHaveBeenCalledOnce();

  await notifier.observeInteractions("session", { approval: [] });
  expect(platform.dismiss).toHaveBeenCalledExactlyOnceWith("session");
});

it("announces a new ledger result even when a short turn never appears running", async () => {
  const { notifier, platform } = fixture();
  await notifier.update([session("idle", { readState: result("old") })]);
  expect(platform.show).not.toHaveBeenCalled();
  await notifier.update([session("idle", { readState: result("new") })]);
  expect(platform.show.mock.calls.map(([notice]) => notice.body)).toEqual(["已完成"]);
  await notifier.update([session("idle", { readState: result("new") })]);
  expect(platform.show).toHaveBeenCalledOnce();
});

it("uses the Agent and workspace for a title derived from the first message", async () => {
  const { notifier, platform } = fixture();
  await notifier.update([
    session("awaiting-approval", {
      agent: "claude-code",
      title: "private synthetic first message",
      notificationTitle: undefined,
      workspaceName: "Test Workspace",
    }),
  ]);
  await notifier.observeInteractions("session", { approval: ["a"] });
  expect(platform.show.mock.calls[0]?.[0]).toMatchObject({
    title: "Claude Code · Test Workspace",
    body: "等待审批",
  });
});

it("keeps Lead fault and urgent todo notices independent and dismisses a recovered Lead", async () => {
  const f = fixture();
  const dueFrom = 100_000;
  let now = dueFrom;
  const notices = new DesktopProjectAgentNotices({
    platform: f.platform,
    canDeliver: () => f.state.deliver,
    openBlockingTodos: async (_lead, _workspace, ids) => new Set(ids),
    isViewing: (id) => id === f.state.watching,
    silent: () => false,
    locale: () => "zh-CN",
    now: () => now,
  });
  const lead = (count: number) =>
    session("idle", {
      orchestration: { role: "lead", ...(count && { reportWait: { since: dueFrom, count } }) },
    });
  try {
    now = dueFrom + LEAD_REPORT_TIMEOUT_MS - 1;
    notices.update([lead(2)]);
    expect(f.platform.show).not.toHaveBeenCalled();
    now++;
    f.state.watching = "session";
    notices.refresh();
    expect(f.platform.show).not.toHaveBeenCalled();
    f.state.watching = undefined;
    notices.refresh();
    const todo = { sessionId: "session", todoId: "urgent-1" };
    notices.urgentTodo(todo);
    notices.urgentTodo(todo);
    notices.urgentTodo({ ...todo, todoId: "urgent-2" });
    await new Promise((resolve) => setImmediate(resolve));
    notices.update([lead(3)]);
    expect(f.platform.show.mock.calls.map(([notice]) => notice)).toEqual([
      expect.objectContaining({
        notificationKey: "lead-unreachable:session",
        body: "主控不可达 · 2 条汇报待投",
      }),
      expect.objectContaining({ notificationKey: "todo:session", body: "待办 · 2 条正挡着活" }),
    ]);
    notices.update([lead(0)]);
    expect(f.platform.dismiss.mock.calls).toEqual([["lead-unreachable:session"]]);
  } finally {
    notices.stop();
  }
});

it("waits a full interval before reminding again after a desktop restart", async () => {
  vi.useFakeTimers();
  const f = fixture();
  const restartedAt = 1_900_000;
  vi.setSystemTime(restartedAt);
  const notices = new DesktopProjectAgentNotices({
    platform: f.platform,
    canDeliver: () => true,
    openBlockingTodos: async (_lead, _workspace, ids) => new Set(ids),
    isViewing: () => false,
    silent: () => false,
    locale: () => "en-US",
  });
  const lead = session("idle", {
    orchestration: { role: "lead", reportWait: { count: 2, since: restartedAt - 1_200_000 } },
  });
  try {
    notices.update([lead]);
    await vi.advanceTimersByTimeAsync(LEAD_REPORT_TIMEOUT_MS - 1);
    expect(f.platform.show).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.platform.show).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ notificationKey: "lead-unreachable:session" }),
      expect.any(Function),
    );
    notices.update([lead]);
    await vi.advanceTimersByTimeAsync(LEAD_REPORT_TIMEOUT_MS);
    expect(f.platform.show).toHaveBeenCalledOnce();
  } finally {
    notices.stop();
    vi.useRealTimers();
  }
});

it.each([
  ["zh-CN", 2, "主控在别处打开 · 2 条汇报待投"],
  ["zh-Hant", 2, "主控已在別處開啟 · 2 條回報待投"],
  ["en-US", 1, "Lead open elsewhere · 1 report pending"],
  ["en-US", 2, "Lead open elsewhere · 2 reports pending"],
  ["ja-JP", 2, "主担当が別で開かれています · 未送信の報告 2 件"],
] as const)(
  "alerts for occupied Lead reports in %s after the full wait",
  async (locale, count, body) => {
    vi.useFakeTimers();
    const { platform } = fixture();
    const since = Date.now();
    const reportWait = { since, count, openElsewhere: true as const };
    const notices = new DesktopProjectAgentNotices({
      platform,
      canDeliver: () => true,
      openBlockingTodos: async () => new Set(),
      isViewing: () => false,
      silent: () => false,
      locale: () => locale,
    });
    try {
      notices.update([session("idle", { orchestration: { role: "lead", reportWait } })]);
      await vi.advanceTimersByTimeAsync(LEAD_REPORT_TIMEOUT_MS - 1);
      expect(platform.show).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(platform.show.mock.calls.map(([notice]) => notice.body)).toEqual([body]);
    } finally {
      notices.stop();
      vi.useRealTimers();
    }
  },
);

it.each(["viewing", "quiet"] as const)(
  "verifies delayed blocking todos before delivery and dismisses them on resolution (%s)",
  async (hold) => {
    vi.useFakeTimers();
    const f = fixture();
    const open = new Set(["resolved-during-hold", "still-blocking"]);
    const notices = new DesktopProjectAgentNotices({
      platform: f.platform,
      canDeliver: () => f.state.deliver,
      isViewing: (id) => id === f.state.watching,
      openBlockingTodos: async (_lead, _workspace, ids) =>
        new Set(ids.filter((id) => open.has(id))),
      silent: () => false,
      locale: () => "en-US",
    });
    const row = session("idle", { indexedSessionId: "canonical" });
    try {
      f.state.watching = hold === "viewing" ? "canonical" : undefined;
      f.state.deliver = hold !== "quiet";
      notices.update([row]);
      notices.urgentTodo({ sessionId: "canonical", todoId: "resolved-during-hold" });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.platform.show).not.toHaveBeenCalled();
      open.delete("resolved-during-hold");
      f.state.watching = undefined;
      f.state.deliver = true;
      notices.update([row]);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.platform.show).not.toHaveBeenCalled();

      notices.urgentTodo({ sessionId: "canonical", todoId: "still-blocking" });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.platform.show).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sessionId: "session", notificationKey: "todo:canonical" }),
        expect.any(Function),
      );
      f.platform.dismiss.mockClear();
      open.clear();
      notices.update([row]);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.platform.dismiss).toHaveBeenCalledExactlyOnceWith("todo:canonical");
    } finally {
      notices.stop();
      vi.useRealTimers();
    }
  },
);

it.each(["remote", "archived"] as const)("holds urgent todos on %s catalog rows", async (flag) => {
  vi.useFakeTimers();
  const f = fixture();
  const notices = new DesktopProjectAgentNotices({
    platform: f.platform,
    canDeliver: () => true,
    isViewing: () => false,
    openBlockingTodos: async () => new Set(["blocking"]),
    silent: () => false,
    locale: () => "en-US",
  });
  try {
    const row = session("idle");
    notices.update([{ ...row, [flag]: true }]);
    notices.urgentTodo({ sessionId: "session", todoId: "blocking" });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.platform.show).not.toHaveBeenCalled();
    notices.update([row]);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.platform.show).toHaveBeenCalledOnce();
  } finally {
    notices.stop();
    vi.useRealTimers();
  }
});

it("rechecks todo validity after the native notification presenter waits", async () => {
  const f = fixture();
  const open = new Set(["blocking"]);
  let nativeShown = false;
  f.platform.show.mockImplementationOnce(async (_notice, valid) => {
    open.clear();
    nativeShown = (await valid?.()) ?? true;
    return nativeShown;
  });
  const notices = new DesktopProjectAgentNotices({
    platform: f.platform,
    canDeliver: () => true,
    isViewing: () => false,
    openBlockingTodos: async () => open,
    silent: () => false,
    locale: () => "en-US",
  });
  try {
    notices.update([session("idle")]);
    notices.urgentTodo({ sessionId: "session", todoId: "blocking" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.platform.show).toHaveBeenCalledOnce();
    expect(nativeShown).toBe(false);
  } finally {
    notices.stop();
  }
});
