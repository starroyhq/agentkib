// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Access, Live, SessionCapabilities, WebClient } from "@agentkib/web-client";
type SessionState = NonNullable<Live["state"]>;
import {
  isCodexFollowerUnavailable,
  latestSessionSchedule,
  SessionStatusSlot,
  SessionUnavailableSlot,
  sessionControlRefusalReason,
  sessionDisplayState,
} from "@agentkib/session-ui";
import {
  sessionSendStatusAllows,
  sessionStopCapabilityAllows,
} from "../../../../../../../../packages/session-ui/src/agents/session-turn-controls";
import { render } from "../../desktop-reader-test-utils";

afterEach(cleanup);

const baseAccess: Access = {
  status: "approved",
  protocolVersion: 2,
  experimentalEnabled: true,
  bootId: "boot-1",
  csrfToken: "csrf-1",
  device: {
    id: "desktop-local",
    name: "Desktop",
    accessMode: "full",
    send: true,
    approve: true,
    manage: true,
    advancedControl: true,
    files: true,
    settings: true,
    attachments: true,
  },
};

const baseLive = (overrides: Partial<Live> = {}): Live => ({
  sessionId: "s-1",
  executionMode: "claude-managed",
  status: "idle",
  sendEnabled: true,
  stopEnabled: false,
  revision: 3,
  approvals: [],
  ...overrides,
});

const baseSessionState = (overrides: Partial<SessionState> = {}): SessionState => ({
  version: 1,
  revision: 7,
  execution: { owner: "agentkib", evidence: "inferred" },
  turn: { phase: "outcome-unknown", turnId: null, cause: "writer-unconfirmed" },
  unknownCommands: { knowledge: "known", kinds: [] },
  controls: {
    send: { state: "enabled" },
    stop: { state: "hidden" },
    settings: { state: "enabled" },
    assign: { state: "hidden" },
    takeover: { state: "hidden" },
    steer: { state: "hidden" },
    queue: { state: "hidden" },
    handback: { state: "hidden" },
    resumeQueue: { state: "hidden" },
    report: { state: "hidden" },
    approve: { state: "hidden" },
    answer: { state: "hidden" },
    endProcess: { state: "hidden" },
    fork: { state: "hidden" },
  },
  role: { kind: "none" },
  read: { status: "read", canAcknowledge: false },
  lease: { state: "held", reason: "writer-unconfirmed" },
  queue: { state: "running", reason: null },
  modelEntry: "agentkib",
  projectAgentToolsReady: null,
  ...overrides,
});

const baseCaps = (overrides: Partial<SessionCapabilities> = {}): SessionCapabilities => ({
  sessionId: "s-1",
  executionMode: "claude-managed",
  status: "idle",
  features: {
    reconcile: { available: true },
    "queue-resume": { available: true },
    send: { available: true },
    stop: { available: true },
  },
  ...overrides,
});

describe("SessionUnavailableSlot (Slot B)", () => {
  it.each([
    ["zh-CN", "写入锁定 · 需重启 Mac"],
    ["zh-Hant", "寫入鎖定 · 需重啟 Mac"],
    ["ja-JP", "書き込みロック中 · Mac を再起動"],
    ["en-US", "Writes locked · Restart Mac"],
  ] as const)(
    "shows the host-confirmed restart at the composer position in %s",
    (locale, label) => {
      const live = baseLive({
        status: "outcome-unknown",
        sendEnabled: false,
        reason: "Claude process cleanup unconfirmed",
      });
      const capabilities = baseCaps({
        features: {
          "writer-cleanup-restart": { available: true },
        },
      });
      const props = {
        sessionId: "s-1",
        access: baseAccess,
        client: {} as WebClient,
        online: true,
        controlReady: true,
        busy: false,
        locale,
        refresh: vi.fn(),
      };
      const view = render(
        <SessionUnavailableSlot
          {...props}
          live={live}
          capabilities={capabilities}
          showNotDispatched
          onRetrySend={vi.fn()}
        />,
      );
      expect(screen.getByText(label)).toBeVisible();
      expect(view.container.querySelector("[data-session-composer-lock]")).toBeVisible();
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
      view.rerender(<SessionUnavailableSlot {...props} live={live} capabilities={baseCaps()} />);
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    },
  );

  it.each([
    ["sending is enabled", { sendEnabled: true }],
    ["the session is running", { status: "running" }],
    ["the terminal owns the session", { executionMode: "claude-follower" }],
    [
      "takeover is being confirmed",
      { state: baseSessionState({ lease: { state: "held", reason: "takeover-unconfirmed" } }) },
    ],
  ] satisfies [string, Partial<Live>][])(
    "keeps the composer slot unlocked when %s",
    (_, overrides) => {
      const view = render(
        <SessionUnavailableSlot
          sessionId="s-1"
          access={baseAccess}
          client={{} as WebClient}
          live={baseLive({ status: "outcome-unknown", sendEnabled: false, ...overrides })}
          capabilities={baseCaps({ features: { "writer-cleanup-restart": { available: true } } })}
          online
          controlReady
          busy={false}
          locale="en-US"
          refresh={vi.fn()}
        />,
      );
      expect(view.container.querySelector("[data-session-composer-lock]")).not.toBeInTheDocument();
      expect(screen.queryByText("Writes locked · Restart Mac")).not.toBeInTheDocument();
    },
  );

  it("keeps End process out of the restart lock even with conflicting capabilities", () => {
    const managedAction = vi.fn(async () => ({ reconciled: true }));
    const view = render(
      <SessionUnavailableSlot
        sessionId="s-1"
        access={baseAccess}
        client={{ managedAction } as unknown as WebClient}
        live={baseLive({
          status: "outcome-unknown",
          sendEnabled: false,
          revision: 7,
          state: baseSessionState(),
        })}
        capabilities={baseCaps({
          features: {
            "writer-cleanup-restart": { available: true },
            "end-process": { available: true },
          },
        })}
        revision={7}
        online
        controlReady
        busy={false}
        locale="en-US"
        refresh={vi.fn()}
      />,
    );
    const lock = view.container.querySelector("[data-session-composer-lock]");
    expect(lock).toBeVisible();
    expect(screen.getByText("Writes locked · Restart Mac")).toBeVisible();
    expect(screen.queryByRole("button", { name: "End process" })).not.toBeInTheDocument();
    expect(managedAction).not.toHaveBeenCalled();
  });

  it("only offers permitted recovery actions in the restart card", async () => {
    const fork = vi.fn(async () => undefined);
    const live = baseLive({
      status: "outcome-unknown",
      sendEnabled: false,
      state: baseSessionState(),
    });
    const capabilities = baseCaps({
      features: {
        "writer-cleanup-restart": { available: true },
        "end-process": { available: false },
        "recovery-fork": { available: true },
      },
    });
    const props = {
      sessionId: "s-1",
      client: {} as WebClient,
      live,
      capabilities,
      online: true,
      controlReady: true,
      busy: false,
      locale: "en-US" as const,
      fork,
      refresh: vi.fn(),
    };
    const view = render(<SessionUnavailableSlot {...props} access={baseAccess} />);
    const forkButton = screen.getByRole("button", { name: "Fork session" });
    expect(forkButton).toBeEnabled();
    expect(screen.queryByRole("button", { name: "End process" })).not.toBeInTheDocument();
    await act(async () => fireEvent.click(forkButton));
    expect(fork).toHaveBeenCalledOnce();

    view.rerender(
      <SessionUnavailableSlot
        {...props}
        access={{ ...baseAccess, device: { ...baseAccess.device!, manage: false } }}
      />,
    );
    expect(screen.getByText("Writes locked · Restart Mac")).toBeVisible();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("rechecks unresolved input without offering resume or dispatching a write", async () => {
    const managedAction = vi.fn(async () => ({ reconciled: true }));
    const refresh = vi.fn(async () => undefined);
    const runSessionAction = vi.fn(async () => ({ resumed: true }));
    const client = { managedAction } as unknown as WebClient;
    const schedule = {
      paused: true,
      reason: "scheduled-outcome-unknown",
      revision: 2,
      requiresReconcile: true as const,
    };

    const view = render(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({ schedule })}
        capabilities={baseCaps({
          schedule,
          features: {
            reconcile: { available: true },
            "queue-resume": { available: false, reason: "control-outcome-unconfirmed" },
          },
        })}
        client={client}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        refresh={refresh}
        runSessionAction={runSessionAction}
      />,
    );

    expect(screen.queryByText("结果未确认")).not.toBeInTheDocument();
    expect(screen.queryByText("会话队列已暂停")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "核对" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "刷新状态" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "继续" })).not.toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "核对" })));
    expect(refresh).toHaveBeenCalledOnce();
    expect(managedAction).not.toHaveBeenCalled();

    view.rerender(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({ schedule })}
        capabilities={baseCaps({
          schedule,
          features: {
            reconcile: { available: false, reason: "session-busy" },
            "queue-resume": { available: true },
          },
        })}
        client={client}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        refresh={refresh}
        runSessionAction={runSessionAction}
      />,
    );
    expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
    expect(runSessionAction).not.toHaveBeenCalled();
    expect(screen.queryByText("结果未确认")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "核对" })).toBeEnabled();
  });

  it("shows no queue action while automatic reconciliation is required", () => {
    const schedule = {
      paused: true,
      reason: "scheduled-outcome-unknown",
      revision: 2,
      requiresReconcile: true as const,
    };
    const { container } = render(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({ status: "outcome-unknown", schedule })}
        capabilities={baseCaps({ schedule })}
        client={{ managedAction: vi.fn() } as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        refresh={async () => undefined}
      />,
    );

    expect(container.querySelectorAll('[data-session-status-slot="B"]')).toHaveLength(0);
    expect(screen.queryByText("结果未确认")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "核对" })).not.toBeInTheDocument();
    expect(screen.queryByText("会话队列已暂停")).not.toBeInTheDocument();
  });

  it.each([
    ["usage-limit", "等待额度恢复", undefined],
    ["authorization-changed", "需要重新授权", "重新核验授权"],
    ["scheduled-input-unconfirmed", "需要核对未确认操作", "核对"],
    ["control-outcome-unconfirmed", "需要核对未确认操作", "核对"],
  ] as const)("shows an honest %s pause without ordinary resume", (reason, label, action) => {
    const refresh = vi.fn(async () => undefined);
    render(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({ schedule: { paused: true, reason, revision: 2 } })}
        capabilities={baseCaps({
          schedule: { paused: true, reason, revision: 2 },
          features: { "queue-resume": { available: true } },
        })}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        refresh={refresh}
        runSessionAction={vi.fn(async () => ({ accepted: true }))}
      />,
    );
    expect(screen.getByText(label)).toBeVisible();
    expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
    if (action) {
      fireEvent.click(screen.getByRole("button", { name: action }));
      expect(refresh).toHaveBeenCalledOnce();
    } else {
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
    }
  });

  it("keeps a resume in progress visible and offers retry when it fails", async () => {
    let finishRecovery!: (resumed: boolean) => void;
    const recovery = new Promise<boolean>((resolve) => {
      finishRecovery = resolve;
    });
    const runSessionAction = vi.fn(() => recovery);
    const schedule = { paused: true, reason: "user-paused", revision: 3 };
    const props = {
      sessionId: "s-1",
      access: baseAccess,
      live: baseLive({ schedule }),
      capabilities: baseCaps({ schedule }),
      client: {} as unknown as WebClient,
      online: true,
      controlReady: true,
      locale: "zh-CN" as const,
      refresh: vi.fn(async () => undefined),
      runSessionAction,
    };
    const view = render(<SessionUnavailableSlot {...props} busy={false} />);
    fireEvent.click(screen.getByRole("button", { name: "恢复" }));
    view.rerender(<SessionUnavailableSlot {...props} busy />);
    expect(screen.getByRole("button", { name: "恢复中" })).toBeDisabled();

    await act(async () => finishRecovery(false));
    view.rerender(<SessionUnavailableSlot {...props} busy={false} />);
    expect(screen.getByText("恢复失败")).toBeVisible();
    expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
    expect(runSessionAction).toHaveBeenCalledOnce();
  });

  it("picks the fresher schedule revision across live and capabilities", () => {
    const older = { paused: true, reason: "user-paused", revision: 1 };
    const newer = { paused: false, reason: null, revision: 2 };
    expect(
      latestSessionSchedule("s-1", baseLive({ schedule: older }), baseCaps({ schedule: newer })),
    ).toEqual(newer);
  });

  it("keeps manual queue recovery visible alongside scheduled quota continuation", async () => {
    const runSessionAction = vi.fn(async () => ({ accepted: true }));
    const schedule = { paused: true, reason: "user-paused", revision: 4 };

    const view = render(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({ schedule })}
        capabilities={baseCaps({ schedule, features: { "queue-resume": { available: true } } })}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        refresh={async () => undefined}
        runSessionAction={runSessionAction}
      />,
    );

    expect(screen.getByText("会话队列已暂停")).toBeVisible();
    const resume = screen.getByRole("button", { name: "恢复" });
    expect(resume).toBeEnabled();
    expect(resume).not.toHaveAttribute("title");
    fireEvent.click(resume);
    await waitFor(() => expect(runSessionAction).toHaveBeenCalledWith("queue-resume"));

    // U140: a disabled resume action does not take up space above the composer.
    view.rerender(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({ schedule })}
        capabilities={baseCaps({
          schedule,
          features: { "queue-resume": { available: false, reason: "control-outcome-unconfirmed" } },
        })}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        refresh={async () => undefined}
        runSessionAction={runSessionAction}
      />,
    );
    expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
    expect(screen.queryByText("会话队列已暂停")).not.toBeInTheDocument();

    // A quota continuation does not clear a user pause.
    view.rerender(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({
          status: "idle",
          schedule,
          usageLimit: {
            agent: "claude-code",
            message: "5-hour limit",
            autoContinues: 0,
            resetsAt: Date.now() + 60_000,
            kind: "five-hour",
            scope: null,
            continueAt: Date.now() + 65_000,
            manual: null,
          },
        })}
        capabilities={baseCaps({ schedule })}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        refresh={async () => undefined}
        runSessionAction={runSessionAction}
      />,
    );
    expect(screen.getByText("会话队列已暂停")).toBeVisible();
    expect(screen.getByRole("button", { name: "恢复" })).toBeEnabled();
  });

  it("shows Follow unavailable in Slot B and disables send and stop on codex-desktop-ipc-unavailable", async () => {
    const refresh = vi.fn(async () => undefined);
    const codexLive = baseLive({
      executionMode: "codex-managed",
      status: "idle",
      sendEnabled: false,
      stopEnabled: false,
      reason: "codex-desktop-ipc-unavailable",
      ownershipReason: "codex-owner-busy",
    });
    const codexCaps = baseCaps({
      executionMode: "codex-managed",
      reason: "codex-desktop-ipc-unavailable",
      features: {
        send: { available: false, reason: "codex-desktop-ipc-unavailable" },
        stop: { available: false, reason: "codex-desktop-ipc-unavailable" },
      },
    });

    expect(isCodexFollowerUnavailable(codexLive, codexCaps, "s-1")).toBe(true);
    expect(sessionSendStatusAllows(undefined, codexLive, codexCaps, "s-1")).toBe(false);
    expect(sessionStopCapabilityAllows(codexLive, codexCaps, "s-1")).toBe(false);
    expect(
      sessionControlRefusalReason("codex", "codex-desktop-ipc-unavailable", "codex-owner-busy"),
    ).toBe("codex-desktop-ipc-unavailable");

    const display = sessionDisplayState(
      {
        locale: "zh-CN",
        live: codexLive,
        online: true,
        controlReady: true,
        busy: false,
        canSend: false,
        access: baseAccess,
        capabilities: codexCaps,
        selected: "s-1",
        current: {
          id: "s-1",
          agent: "codex",
          title: "Codex thread",
          workspace_id: "w-1",
          availability: "readable",
          archived: false,
          sidechain: false,
        },
        notice: undefined,
      },
      "desktop",
      (code) => code,
    );
    expect(display).toMatchObject({ label: "跟随不可用", continuation: "status-unknown" });

    vi.useFakeTimers();
    render(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={codexLive}
        capabilities={codexCaps}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        refresh={refresh}
      />,
    );

    expect(screen.getByText("跟随不可用")).toBeVisible();
    expect(screen.getByText("Codex")).toBeVisible();
    // It reconnects by itself: no 刷新 button (U49).
    expect(screen.queryByRole("button", { name: "刷新" })).toBeNull();
    try {
      await act(async () => vi.advanceTimersByTime(15_000));
      expect(refresh).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reconnects Codex follow once per 15 seconds across re-renders and never overlaps a slow read", async () => {
    const codexLive = baseLive({
      executionMode: "codex-managed",
      status: "idle",
      sendEnabled: false,
      stopEnabled: false,
      reason: "codex-desktop-ipc-unavailable",
      ownershipReason: "codex-owner-busy",
    });
    const codexCaps = baseCaps({
      executionMode: "codex-managed",
      reason: "codex-desktop-ipc-unavailable",
      features: {
        send: { available: false, reason: "codex-desktop-ipc-unavailable" },
        stop: { available: false, reason: "codex-desktop-ipc-unavailable" },
      },
    });
    let finish!: () => void;
    const refresh = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    vi.useFakeTimers();
    try {
      const slot = () => (
        <SessionUnavailableSlot
          sessionId="s-1"
          access={baseAccess}
          live={codexLive}
          capabilities={codexCaps}
          client={{} as unknown as WebClient}
          online
          controlReady
          busy={false}
          locale="zh-CN"
          // A new function on every render, as the real page passes.
          refresh={() => refresh()}
        />
      );
      const view = render(slot());
      for (let second = 0; second < 15; second++) {
        await act(async () => vi.advanceTimersByTime(1000));
        view.rerender(slot());
      }
      expect(refresh).toHaveBeenCalledOnce();
      // The read hangs for 40 seconds: no new read meanwhile.
      await act(async () => vi.advanceTimersByTime(40_000));
      expect(refresh).toHaveBeenCalledOnce();
      await act(async () => finish());
      await act(async () => vi.advanceTimersByTime(15_000));
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("supports multiple actions in Slot B ready for dual escape hatches without rendering handback", () => {
    const endProcess = vi.fn();
    const forkContinue = vi.fn();

    render(
      <SessionStatusSlot
        slot="B"
        tone="red"
        label="核对失败"
        actions={[
          { id: "end-process", label: "结束进程", variant: "ghost", onClick: endProcess },
          { id: "fork", label: "另开分叉继续", variant: "outline", onClick: forkContinue },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "结束进程" }));
    fireEvent.click(screen.getByRole("button", { name: "另开分叉继续" }));
    expect(endProcess).toHaveBeenCalledOnce();
    expect(forkContinue).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "交回终端" })).not.toBeInTheDocument();
  });

  it("clears the Codex Follow unavailable slot once live/capabilities recover after a 409 refusal", () => {
    const healthyLive = baseLive({
      executionMode: "codex-managed",
      status: "idle",
      sendEnabled: true,
      stopEnabled: false,
      reason: undefined,
    });
    const healthyCaps = baseCaps({
      executionMode: "codex-managed",
      reason: undefined,
      features: { send: { available: true }, stop: { available: true } },
    });

    const view = render(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={undefined}
        capabilities={undefined}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        notice="notDispatched"
        noticeReason="codex-desktop-ipc-unavailable"
        refresh={async () => undefined}
      />,
    );
    expect(screen.getByText("跟随不可用")).toBeVisible();

    // After refresh returns healthy idle + sendable live/capabilities, stale refusal notice must not keep the slot open.
    view.rerender(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={healthyLive}
        capabilities={healthyCaps}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        notice="notDispatched"
        noticeReason="codex-desktop-ipc-unavailable"
        refresh={async () => undefined}
      />,
    );
    expect(screen.queryByText("跟随不可用")).not.toBeInTheDocument();
    expect(view.container.querySelector('[data-session-status-slot="B"]')).toBeNull();
  });

  it("offers 结束进程 from the host's end-process feature when no lease is projected", () => {
    // The backend sends only its own reason text and the feature, not state.lease.
    render(
      <SessionUnavailableSlot
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({
          status: "outcome-unknown",
          sendEnabled: false,
          reason: "Claude process cleanup unconfirmed",
          revision: 7,
        })}
        capabilities={baseCaps({ features: { "end-process": { available: true } } })}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        revision={7}
        refresh={vi.fn(async () => undefined)}
      />,
    );
    expect(screen.getByRole("button", { name: "结束进程" })).toBeEnabled();
  });

  it("gates end-process and recovery-fork strictly to writer-unconfirmed and keeps ordinary outcome-unknown buttonless", async () => {
    const managedAction = vi.fn(async () => ({ reconciled: true }));
    const fork = vi.fn(async () => undefined);
    const refresh = vi.fn(async () => undefined);

    // Ordinary outcome-unknown must stay buttonless even when host advertises end-process and recovery-fork.
    const view = render(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({
          status: "outcome-unknown",
          reason: "control-outcome-unconfirmed",
          revision: 7,
        })}
        capabilities={baseCaps({
          features: {
            reconcile: { available: true },
            "end-process": { available: true },
            "recovery-fork": { available: true },
          },
        })}
        client={{ managedAction } as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        revision={7}
        fork={fork}
        refresh={refresh}
      />,
    );

    expect(screen.queryByText("结果未确认")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "结束进程" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "另开分叉继续" })).not.toBeInTheDocument();

    // Owner-probe failure (claude-owner-check-unavailable) without writer-unconfirmed evidence
    // must NOT be classified as physical background-process occupancy.
    view.rerender(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({
          status: "outcome-unknown",
          reason: "claude-owner-check-unavailable",
          revision: 7,
        })}
        capabilities={baseCaps({
          features: {
            reconcile: { available: false, reason: "claude-owner-check-unavailable" },
            "end-process": { available: false },
            "recovery-fork": { available: true },
          },
        })}
        client={{ managedAction } as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        revision={7}
        fork={fork}
        refresh={refresh}
      />,
    );

    expect(screen.queryByText("结果未确认")).not.toBeInTheDocument();
    expect(screen.queryByText("占用中")).not.toBeInTheDocument();
    expect(screen.queryByText("后台进程")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "结束进程" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "另开分叉继续" })).not.toBeInTheDocument();

    // writer-unconfirmed projected through state.lease.reason with missing process identity
    // keeps End process visible and disabled in place (U16).
    const writerLive = baseLive({
      status: "outcome-unknown",
      sendEnabled: false,
      reason: "Claude process cleanup unconfirmed",
      revision: 7,
      state: baseSessionState({
        lease: { state: "held", reason: "writer-unconfirmed" },
      }),
    });
    view.rerender(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={writerLive}
        capabilities={baseCaps({
          features: {
            reconcile: { available: false, reason: "claude-owner-check-unavailable" },
            "recovery-fork": { available: true },
          },
        })}
        client={{ managedAction } as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        revision={7}
        fork={fork}
        refresh={refresh}
      />,
    );

    expect(screen.getByText("占用中")).toBeVisible();
    expect(screen.getByText("后台进程")).toBeVisible();
    const disabledEnd = screen.getByRole("button", { name: "结束进程" });
    expect(disabledEnd).toBeDisabled();
    expect(disabledEnd).not.toHaveAttribute("title");
    expect(screen.getByRole("button", { name: "另开分叉继续" })).toBeEnabled();

    // writer-unconfirmed with identified process enables both actions.
    view.rerender(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={writerLive}
        capabilities={baseCaps({
          features: {
            reconcile: { available: false, reason: "claude-owner-check-unavailable" },
            "end-process": { available: true },
            "recovery-fork": { available: true },
          },
        })}
        client={{ managedAction } as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        revision={7}
        fork={fork}
        refresh={refresh}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "结束进程" }));
    await waitFor(() =>
      expect(managedAction).toHaveBeenCalledWith(
        "reconcile",
        expect.objectContaining({ endOwnedProcess: true, expectedRevision: 7 }),
      ),
    );
    // The slot is checking after End process; the fork button comes back once that settles.
    await waitFor(() => expect(screen.getByRole("button", { name: "另开分叉继续" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "另开分叉继续" }));
    expect(fork).toHaveBeenCalledOnce();
  });

  it.each([
    [false, "user-paused"],
    [true, "released"],
  ] as const)(
    "hides a pause without pending work or a released session (%s, %s)",
    (hasPendingQueue, reason) => {
      render(
        <SessionUnavailableSlot
          sessionId="s-1"
          access={baseAccess}
          live={baseLive({ schedule: { paused: true, reason, revision: 1 } })}
          hasPendingQueue={hasPendingQueue}
          capabilities={baseCaps({ features: { "queue-resume": { available: true } } })}
          client={{} as WebClient}
          online
          controlReady
          busy={false}
          locale="zh-CN"
          refresh={async () => undefined}
        />,
      );
      expect(screen.queryByText("会话队列已暂停")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
    },
  );

  it("shows Queue paused + Resume when host queue paused with queue-resume available (U122)", async () => {
    const runSessionAction = vi.fn(async () => ({ resumed: true }));
    const schedule = {
      paused: true,
      reason: "user-paused",
      revision: 3,
    };

    render(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({ schedule })}
        capabilities={baseCaps({
          schedule,
          features: {
            reconcile: { available: true },
            "queue-resume": { available: true },
          },
        })}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        runSessionAction={runSessionAction}
        refresh={async () => undefined}
      />,
    );

    expect(screen.getByText("会话队列已暂停")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "恢复" }));
    await waitFor(() => expect(runSessionAction).toHaveBeenCalledWith("queue-resume"));
  });

  it.each([
    { reason: "usage-limit", scheduled: true, requiresReconcile: false },
    { reason: "usage-limit", scheduled: true, requiresReconcile: true },
    { reason: "scheduled-outcome-unknown", scheduled: true, requiresReconcile: true },
    { reason: "scheduled-outcome-unknown", scheduled: true, requiresReconcile: false },
    { reason: "user-paused", scheduled: true, requiresReconcile: false },
    { reason: "usage-limit", scheduled: false, requiresReconcile: false },
  ])(
    "shows queue recovery when needed during a quota wait ($reason, $scheduled, $requiresReconcile)",
    async ({ reason, scheduled, requiresReconcile }) => {
      const runSessionAction = vi.fn(async () => ({ resumed: true }));
      render(
        <SessionUnavailableSlot
          hasPendingQueue
          sessionId="s-1"
          access={baseAccess}
          live={baseLive({
            status: "idle",
            schedule: {
              paused: true,
              reason,
              revision: 3,
              ...(requiresReconcile ? { requiresReconcile: true } : {}),
            },
            usageLimit: {
              agent: "claude-code",
              message: "Usage limit",
              kind: "weekly",
              scope: null,
              resetsAt: Date.now() - 60_000,
              continueAt: scheduled ? Date.now() + 60_000 : null,
              manual: scheduled ? null : "off",
              autoContinues: 0,
            },
          })}
          capabilities={baseCaps({ features: { "queue-resume": { available: true } } })}
          client={{} as unknown as WebClient}
          online
          controlReady
          busy={false}
          locale="zh-CN"
          runSessionAction={runSessionAction}
          refresh={async () => undefined}
        />,
      );
      if (reason !== "user-paused") {
        const label =
          reason === "usage-limit" && !requiresReconcile ? /等待额度恢复/ : "需要核对未确认操作";
        expect(screen.getByText(label)).toBeVisible();
        expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
        expect(runSessionAction).not.toHaveBeenCalled();
        return;
      }
      expect(screen.getByText("会话队列已暂停")).toBeVisible();
      const resume = screen.getByRole("button", { name: "恢复" });
      expect(resume).toBeEnabled();
      fireEvent.click(resume);
      await waitFor(() => expect(runSessionAction).toHaveBeenCalledOnce());
    },
  );

  it("shows writer recovery independently of an unresolved paused queue", async () => {
    const runSessionAction = vi.fn(async () => ({ resumed: true }));
    const managedAction = vi.fn(async () => ({ reconciled: true }));
    const { container } = render(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({
          status: "outcome-unknown",
          sendEnabled: false,
          state: baseSessionState(),
          schedule: {
            paused: true,
            reason: "scheduled-outcome-unknown",
            revision: 2,
            requiresReconcile: true,
          },
        })}
        capabilities={baseCaps({
          features: {
            "end-process": { available: true },
            "queue-resume": { available: true },
          },
        })}
        client={{ managedAction } as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        revision={3}
        runSessionAction={runSessionAction}
        refresh={async () => undefined}
      />,
    );
    expect(container.querySelectorAll('[data-session-status-slot="B"]')).toHaveLength(1);
    expect(screen.getByText("占用中")).toBeVisible();
    expect(screen.queryByText("会话队列已暂停")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "恢复" })).not.toBeInTheDocument();
    expect(runSessionAction).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "结束进程" }));
    await waitFor(() =>
      expect(managedAction).toHaveBeenCalledWith(
        "reconcile",
        expect.objectContaining({ endOwnedProcess: true, expectedRevision: 3 }),
      ),
    );
  });

  it("renders notDispatched with bound Retry action and omits Retry when no action is bound", async () => {
    const onRetrySend = vi.fn(async () => undefined);
    const onRetryControl = vi.fn(async () => undefined);
    const refresh = vi.fn(async () => undefined);
    const view = render(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={baseLive()}
        capabilities={baseCaps()}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        showNotDispatched
        notDispatchedActionKind="send"
        onRetrySend={onRetrySend}
        refresh={refresh}
      />,
    );

    expect(screen.getByText("未发送")).toBeVisible();
    expect(screen.queryByText(/不会自动重发|请刷新/)).not.toBeInTheDocument();
    const retryButton = screen.getByRole("button", { name: "重试" });
    expect(retryButton).toBeEnabled();
    expect(retryButton).not.toHaveAttribute("title");
    fireEvent.click(retryButton);
    await waitFor(() => expect(onRetrySend).toHaveBeenCalledOnce());
    expect(refresh).not.toHaveBeenCalled();

    view.rerender(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={baseLive()}
        capabilities={baseCaps()}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        showNotDispatched
        notDispatchedActionKind="control"
        onRetrySend={onRetryControl}
        refresh={refresh}
      />,
    );
    expect(screen.getByText("未执行")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(onRetryControl).toHaveBeenCalledOnce());
    expect(refresh).not.toHaveBeenCalled();

    view.rerender(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={baseLive()}
        capabilities={baseCaps()}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        showNotDispatched
        notDispatchedActionKind="control"
        refresh={refresh}
      />,
    );
    expect(screen.getByText("未执行")).toBeVisible();
    expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
  });

  it("trusts current live state.lease over stale capabilities for the same session", () => {
    const managedAction = vi.fn(async () => ({ reconciled: true }));
    const fork = vi.fn(async () => undefined);
    const refresh = vi.fn(async () => undefined);

    const staleCaps = {
      ...baseCaps({
        features: {
          reconcile: { available: false, reason: "claude-owner-check-unavailable" },
          "end-process": { available: true },
          "recovery-fork": { available: true },
        },
      }),
      execution: {
        owner: null,
        observed: false,
        confidence: "unknown",
        lease: { state: "held", reason: "writer-unconfirmed" },
      },
    } as unknown as SessionCapabilities;

    const view = render(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({
          status: "outcome-unknown",
          reason: "control-outcome-unconfirmed",
          revision: 8,
          state: baseSessionState({
            revision: 8,
            turn: { phase: "outcome-unknown", turnId: null, cause: "input-unconfirmed" },
            lease: { state: "none", reason: null },
          }),
        })}
        capabilities={staleCaps}
        client={{ managedAction } as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        revision={8}
        fork={fork}
        refresh={refresh}
      />,
    );

    expect(screen.queryByText("结果未确认")).not.toBeInTheDocument();
    expect(screen.queryByText("占用中")).not.toBeInTheDocument();
    expect(screen.queryByText("后台进程")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "结束进程" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "另开分叉继续" })).not.toBeInTheDocument();

    // Contested lease (not writer-unconfirmed) also does not trigger owned-process recovery.
    view.rerender(
      <SessionUnavailableSlot
        hasPendingQueue
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({
          status: "outcome-unknown",
          reason: "writer-unconfirmed",
          revision: 9,
          state: baseSessionState({
            revision: 9,
            lease: { state: "held", reason: "contested" },
          }),
        })}
        capabilities={staleCaps}
        client={{ managedAction } as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        revision={9}
        fork={fork}
        refresh={refresh}
      />,
    );

    expect(screen.queryByText("结果未确认")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "结束进程" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "另开分叉继续" })).not.toBeInTheDocument();
  });

  it.each(["reconciling", "unconfirmed"] as const)(
    "keeps a cold-opened host %s phase with no identified message out of Slot B",
    (phase) => {
      vi.useFakeTimers();
      try {
        const view = render(
          <SessionUnavailableSlot
            hasPendingQueue
            sessionId="s-1"
            access={baseAccess}
            live={baseLive({ reconciliation: { phase } })}
            capabilities={baseCaps()}
            client={{} as unknown as WebClient}
            online
            controlReady
            busy={false}
            locale="zh-CN"
            refresh={async () => undefined}
          />,
        );
        act(() => vi.advanceTimersByTime(301));
        expect(view.container.querySelector('[data-session-status-slot="B"]')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
