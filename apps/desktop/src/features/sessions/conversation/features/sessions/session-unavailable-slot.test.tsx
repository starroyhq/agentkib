// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Access, Live, SessionCapabilities, WebClient } from "@agentkib/web-client";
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
  it("shows queue outcome-unconfirmed status in Slot B without manual reconcile buttons", async () => {
    const managedAction = vi.fn(async () => ({ reconciled: true }));
    const refresh = vi.fn(async () => undefined);
    const client = { managedAction } as unknown as WebClient;
    const schedule = {
      paused: true,
      reason: "scheduled-outcome-unknown",
      revision: 2,
      requiresReconcile: true as const,
    };

    const view = render(
      <SessionUnavailableSlot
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
        bannerReconcileOutcome={false}
        refresh={refresh}
      />,
    );

    expect(screen.getByText("结果未确认")).toBeVisible();
    expect(screen.getByText("队列")).toBeVisible();
    expect(screen.queryByRole("button", { name: "核对" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "刷新状态" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "继续" })).not.toBeInTheDocument();
    expect(managedAction).not.toHaveBeenCalled();

    view.rerender(
      <SessionUnavailableSlot
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({ schedule })}
        capabilities={baseCaps({
          schedule,
          features: {
            reconcile: { available: false, reason: "session-busy" },
          },
        })}
        client={client}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        bannerReconcileOutcome={false}
        refresh={refresh}
      />,
    );
    expect(screen.getByText("结果未确认")).toBeVisible();
    expect(screen.queryByRole("button", { name: "核对" })).not.toBeInTheDocument();
  });

  it("deduplicates turn and queue unconfirmed status into a single Slot B bar with no manual verify button", () => {
    const schedule = {
      paused: true,
      reason: "scheduled-outcome-unknown",
      revision: 2,
      requiresReconcile: true as const,
    };
    const { container } = render(
      <SessionUnavailableSlot
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({ status: "outcome-unknown", schedule })}
        capabilities={baseCaps({ schedule })}
        client={{ managedAction: vi.fn() } as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        bannerReconcileOutcome
        refresh={async () => undefined}
      />,
    );

    expect(container.querySelectorAll('[data-session-status-slot="B"]')).toHaveLength(1);
    expect(screen.getByText("结果未确认")).toBeVisible();
    expect(screen.queryByRole("button", { name: "核对" })).not.toBeInTheDocument();
    expect(screen.queryByText("队列")).not.toBeInTheDocument();
  });

  it("picks the fresher schedule revision across live and capabilities", () => {
    const older = { paused: true, reason: "user-paused", revision: 1 };
    const newer = { paused: false, reason: null, revision: 2 };
    expect(
      latestSessionSchedule("s-1", baseLive({ schedule: older }), baseCaps({ schedule: newer })),
    ).toEqual(newer);
  });

  it("shows paused host queue with Resume action, enforces U16 dimming, and yields to scheduled usage limits", async () => {
    const runSessionAction = vi.fn(async () => ({ accepted: true }));
    const schedule = { paused: true, reason: "user-paused", revision: 4 };

    const view = render(
      <SessionUnavailableSlot
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({ schedule })}
        capabilities={baseCaps({ schedule, features: { "queue-resume": { available: true } } })}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        bannerReconcileOutcome={false}
        refresh={async () => undefined}
        runSessionAction={runSessionAction}
      />,
    );

    expect(screen.getByText("排队已暂停")).toBeVisible();
    const resume = screen.getByRole("button", { name: "恢复" });
    expect(resume).toBeEnabled();
    expect(resume).not.toHaveAttribute("title");
    fireEvent.click(resume);
    await waitFor(() => expect(runSessionAction).toHaveBeenCalledWith("queue-resume"));

    // U16: unavailable queue-resume stays visible and disabled without hover title.
    view.rerender(
      <SessionUnavailableSlot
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
        bannerReconcileOutcome={false}
        refresh={async () => undefined}
        runSessionAction={runSessionAction}
      />,
    );
    const disabledResume = screen.getByRole("button", { name: "恢复" });
    expect(disabledResume).toBeDisabled();
    expect(disabledResume).not.toHaveAttribute("title");

    // Usage limit with scheduled auto-continue takes precedence over queue-paused bar.
    view.rerender(
      <SessionUnavailableSlot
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
        bannerReconcileOutcome={false}
        refresh={async () => undefined}
        runSessionAction={runSessionAction}
      />,
    );
    expect(screen.queryByText("排队已暂停")).not.toBeInTheDocument();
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

    render(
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
        bannerReconcileOutcome={false}
        refresh={refresh}
      />,
    );

    expect(screen.getByText("跟随不可用")).toBeVisible();
    expect(screen.getByText("Codex")).toBeVisible();
    const refreshButton = screen.getByRole("button", { name: "刷新" });
    fireEvent.click(refreshButton);
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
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
        sessionId="s-1"
        access={baseAccess}
        live={undefined}
        capabilities={undefined}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        bannerReconcileOutcome={false}
        notice="notDispatched"
        noticeReason="codex-desktop-ipc-unavailable"
        refresh={async () => undefined}
      />,
    );
    expect(screen.getByText("跟随不可用")).toBeVisible();

    // After refresh returns healthy idle + sendable live/capabilities, stale refusal notice must not keep the slot open.
    view.rerender(
      <SessionUnavailableSlot
        sessionId="s-1"
        access={baseAccess}
        live={healthyLive}
        capabilities={healthyCaps}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        bannerReconcileOutcome={false}
        notice="notDispatched"
        noticeReason="codex-desktop-ipc-unavailable"
        refresh={async () => undefined}
      />,
    );
    expect(screen.queryByText("跟随不可用")).not.toBeInTheDocument();
  });

  it("shows short outcome-unconfirmed status with no manual verify or refresh button regardless of manage grant", () => {
    const managedAction = vi.fn(async () => ({ reconciled: false, reason: "claude-owner-busy" }));
    const refresh = vi.fn(async () => undefined);
    const client = { managedAction } as unknown as WebClient;
    const schedule = {
      paused: true,
      reason: "scheduled-outcome-unknown",
      revision: 2,
      requiresReconcile: true as const,
    };

    const view = render(
      <SessionUnavailableSlot
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({ schedule })}
        capabilities={baseCaps({ schedule, features: { reconcile: { available: true } } })}
        client={client}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        bannerReconcileOutcome={false}
        refresh={refresh}
      />,
    );

    expect(screen.getByText("结果未确认")).toBeVisible();
    expect(screen.queryByRole("button", { name: "核对" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "刷新状态" })).not.toBeInTheDocument();

    view.rerender(
      <SessionUnavailableSlot
        sessionId="s-1"
        access={{ ...baseAccess, device: { ...baseAccess.device!, manage: false } }}
        live={baseLive({ schedule })}
        capabilities={baseCaps({ schedule, features: { reconcile: { available: true } } })}
        client={client}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        bannerReconcileOutcome={false}
        refresh={refresh}
      />,
    );
    expect(screen.getByText("结果未确认")).toBeVisible();
    expect(screen.queryByRole("button", { name: "核对" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "刷新状态" })).not.toBeInTheDocument();
    expect(managedAction).not.toHaveBeenCalled();
  });

  it("preserves end-process and recovery-fork actions in Slot B when capabilities allow", async () => {
    const managedAction = vi.fn(async () => ({ reconciled: true }));
    const fork = vi.fn(async () => undefined);
    const refresh = vi.fn(async () => undefined);

    render(
      <SessionUnavailableSlot
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({ status: "outcome-unknown", revision: 7 })}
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
        bannerReconcileOutcome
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
    fireEvent.click(screen.getByRole("button", { name: "另开分叉继续" }));
    expect(fork).toHaveBeenCalledOnce();
  });

  it("renders pending send outcomes as buttonless Slot B checking and unconfirmed states with no yellow strip", () => {
    const continueOutcome = vi.fn();
    const pending = {
      requestId: "req-1",
      sessionId: "s-1",
      kind: "send" as const,
    };

    const view = render(
      <SessionUnavailableSlot
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({ status: "running", sendEnabled: true })}
        capabilities={baseCaps()}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        bannerReconcileOutcome={false}
        selectedOutcomes={[pending]}
        canContinueOutcome={() => false}
        continueOutcome={continueOutcome}
        refresh={async () => undefined}
      />,
    );

    expect(screen.getByText("核对中")).toBeVisible();
    expect(screen.queryByText(/不会自动重发|上次发送结果/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "继续" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "核对" })).not.toBeInTheDocument();

    view.rerender(
      <SessionUnavailableSlot
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({ status: "running", sendEnabled: true })}
        capabilities={baseCaps()}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        bannerReconcileOutcome={false}
        selectedOutcomes={[pending]}
        canContinueOutcome={() => true}
        continueOutcome={continueOutcome}
        refresh={async () => undefined}
      />,
    );

    expect(screen.getByText("结果未确认")).toBeVisible();
    expect(screen.queryByRole("button", { name: "继续" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "核对" })).not.toBeInTheDocument();
    expect(continueOutcome).not.toHaveBeenCalled();
  });

  it("shows buttonless Slot B checking for a running Claude managed pending send even when bannerReconcileOutcome is set by client notice", () => {
    const continueOutcome = vi.fn();
    const pending = {
      requestId: "req-claude-running",
      sessionId: "s-1",
      kind: "steer" as const,
    };

    render(
      <SessionUnavailableSlot
        sessionId="s-1"
        access={baseAccess}
        live={baseLive({ executionMode: "claude-managed", status: "running", sendEnabled: true })}
        capabilities={baseCaps()}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        bannerReconcileOutcome
        notice="uncertain"
        selectedOutcomes={[pending]}
        canContinueOutcome={() => false}
        continueOutcome={continueOutcome}
        refresh={async () => undefined}
      />,
    );

    expect(screen.getByText("核对中")).toBeVisible();
    expect(screen.queryByRole("button", { name: "继续" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "核对" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "刷新状态" })).not.toBeInTheDocument();
  });

  it("renders notDispatched as short Slot B status with Retry action and no explanatory prose", async () => {
    const onRetrySend = vi.fn(async () => undefined);
    const refresh = vi.fn(async () => undefined);
    const view = render(
      <SessionUnavailableSlot
        sessionId="s-1"
        access={baseAccess}
        live={baseLive()}
        capabilities={baseCaps()}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        bannerReconcileOutcome={false}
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
        sessionId="s-1"
        access={baseAccess}
        live={baseLive()}
        capabilities={baseCaps()}
        client={{} as unknown as WebClient}
        online
        controlReady
        busy={false}
        locale="zh-CN"
        bannerReconcileOutcome={false}
        showNotDispatched
        notDispatchedActionKind="control"
        refresh={refresh}
      />,
    );
    expect(screen.getByText("未执行")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  });
});
