// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SessionDetailComposerNotices,
  SessionInteractionDock,
  type SessionSurface,
} from "@agentkib/session-ui";
import {
  ApiError,
  WebClient,
  type Access,
  type Approval,
  type ConversationClientBridge,
  type Live,
  type UserQuestionRequest,
} from "@agentkib/web-client";
import type { RemoteErrorCode } from "@agentkib/runtime-protocol";
import interactionRefusalFixture from "../../../../../packages/runtime-protocol/test/fixtures/interaction-refusals.json";
import { useSessionController } from "./conversation/desktop-session-controller";

type RefusalScenario = {
  id: string;
  description: string;
  response: {
    httpStatus: number;
    error: string;
    reason: RemoteErrorCode | null;
    controlOutcome: "not-dispatched" | "unknown";
  };
  expected: {
    cardState: "expired" | "handled-elsewhere" | "not-delivered" | "checking";
    automaticRetries: number;
    retryable: boolean;
    reconcileOnly: boolean;
  };
};

const { scenarios } = interactionRefusalFixture as { scenarios: RefusalScenario[] };

const sampleApproval: Approval = {
  requestId: "approval-refusal-1",
  turnId: "turn-refusal-1",
  method: "item/commandExecution/requestApproval",
  toolName: "Bash",
  command: "echo check",
  availableDecisions: ["accept", "decline"],
  supported: true,
  unsupportedReason: null,
};

const sampleQuestion: UserQuestionRequest = {
  requestId: "question-refusal-1",
  turnId: "turn-refusal-1",
  method: "item/tool/requestUserInput",
  supported: true,
  unsupportedReason: null,
  questions: [
    {
      id: "choice",
      question: "选择执行方式？",
      options: [{ label: "方案 A" }, { label: "方案 B" }],
      multiSelect: false,
      allowCustom: false,
    },
  ],
};

function Harness({ client, surface = "desktop" }: { client: WebClient; surface?: SessionSurface }) {
  const session = useSessionController({ client, embedded: true });
  return (
    <div
      data-testid="refusal-harness"
      data-sessions-count={session.sessions.length}
      data-control-ready={String(session.controlReady)}
      data-notice={session.notice ?? ""}
      data-notice-source={session.noticeSource ?? ""}
    >
      <button type="button" onClick={() => session.choose("session")}>
        open-session
      </button>
      <SessionDetailComposerNotices
        agent={session.current?.agent}
        accessMode={session.access?.device?.accessMode}
        live={session.live?.sessionId === session.selected ? session.live : undefined}
        notice={session.notice}
        noticeSource={session.noticeSource}
        noticeReason={session.noticeReason}
        noticeText={session.notice ? `NOTICE:${session.notice}` : undefined}
        hasSeparateBanner={false}
        interactions={
          <SessionInteractionDock
            session={{ ...session, locale: "zh-CN" }}
            agent="Claude Code"
            surface={surface}
          />
        }
      />
    </div>
  );
}

beforeEach(() => {
  sessionStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

async function mountScenario(
  kind: "approval" | "question",
  scenario: RefusalScenario,
  options: {
    surface?: SessionSurface;
    keepReceiptPending?: boolean;
    keepItemAfterRefresh?: boolean;
  } = {},
) {
  const { surface = "desktop", keepReceiptPending = false, keepItemAfterRefresh = false } = options;
  const access: Access = {
    status: "approved",
    protocolVersion: 2,
    bootId: "host-boot",
    csrfToken: "test",
    experimentalEnabled: true,
    device: {
      id: "desktop-device",
      name: "Desktop",
      send: true,
      approve: true,
      accessMode: "full",
    },
  };
  let currentLive: Live = {
    sessionId: "session",
    executionMode: "claude-managed",
    runtimeBootId: "runtime-boot",
    status: kind === "approval" ? "awaiting-approval" : "awaiting-input",
    revision: 2,
    sendEnabled: false,
    stopEnabled: true,
    approvals: kind === "approval" ? [sampleApproval] : [],
    questions: kind === "question" ? [sampleQuestion] : [],
  };
  const submissions: Array<{ path: string; requestId?: string }> = [];
  const bridge: ConversationClientBridge = {
    async request<Result>(path: string, body?: unknown) {
      const operation = path.split("?")[0]!;
      const respond = (value: unknown) => value as Result;
      if (operation === "access") return respond(access);
      if (operation === "catalog") {
        return respond({
          indexEnabled: true,
          sessions: [
            {
              id: "session",
              agent: "claude-code",
              availability: "readable",
              workspace_id: "workspace",
              archived: false,
              sidechain: false,
            },
          ],
        });
      }
      if (operation === "events") return respond({ events: [], warnings: [] });
      if (operation === "managed/capabilities") {
        return respond({
          sessionId: "session",
          executionMode: "claude-managed",
          status: currentLive.status,
          features: { send: { available: true }, stop: { available: true } },
        });
      }
      if (operation === "live") return respond(currentLive);
      if (operation.startsWith("requests/")) {
        if (keepReceiptPending) {
          return respond({ found: true, status: "unknown" });
        }
        return respond({ found: false });
      }
      if (operation === "approve" || operation === "answer") {
        submissions.push({
          path: operation,
          requestId: (body as { requestId?: string } | undefined)?.requestId,
        });
        const isTerminal =
          scenario.expected.cardState === "expired" ||
          scenario.expected.cardState === "handled-elsewhere";
        if (isTerminal && !keepItemAfterRefresh) {
          currentLive = {
            ...currentLive,
            revision: currentLive.revision + 1,
            status: "running",
            approvals: [],
            questions: [],
          };
        }
        throw new ApiError(
          scenario.response.httpStatus,
          scenario.response.error,
          scenario.response.controlOutcome,
          scenario.response.reason ?? undefined,
        );
      }
      return respond({});
    },
    stream(id, handlers) {
      let closed = false;
      queueMicrotask(() => {
        if (closed) return;
        handlers.open();
        if (id) {
          handlers.event(
            "session-event",
            JSON.stringify({
              protocolVersion: 2,
              subscriptionId: "stream",
              sessionId: id,
              runtimeBootId: "runtime-boot",
              epoch: "epoch",
              seq: 0,
              cursor: "cursor-0",
              type: "snapshot",
              payload: { live: currentLive },
            }),
          );
        }
      });
      return () => {
        closed = true;
      };
    },
    uploadAttachment: vi.fn(),
  };

  const client = new WebClient(undefined, { type: "same-origin" }, bridge);
  const view = render(<Harness client={client} surface={surface} />);
  await waitFor(() =>
    expect(screen.getByTestId("refusal-harness")).toHaveAttribute("data-sessions-count", "1"),
  );
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "open-session" }));
  });
  const regionName = kind === "approval" ? "等待审批" : "有问题待回答";
  await waitFor(() => {
    expect(screen.getByTestId("refusal-harness")).toHaveAttribute("data-control-ready", "true");
    expect(screen.getByRole("region", { name: regionName })).toBeVisible();
  });
  return { view, submissions, regionName };
}

describe("interaction-refusals.json shared refusal scenarios", () => {
  it.each(
    scenarios.flatMap((scenario) =>
      (["approval", "question"] as const).map((kind) => ({
        label: `${scenario.id} (${kind})`,
        kind,
        scenario,
      })),
    ),
  )(
    "$label matches expected card state with zero automatic retries",
    async ({ kind, scenario }) => {
      const { submissions, regionName } = await mountScenario(kind, scenario, {
        keepReceiptPending: scenario.expected.reconcileOnly,
      });

      const card = screen.getByRole("region", { name: regionName });
      const triggerButton =
        kind === "approval"
          ? within(card).getByRole("button", { name: "允许一次" })
          : within(card).getByRole("button", { name: "方案 A" });

      fireEvent.click(triggerButton);

      await waitFor(() => expect(submissions).toHaveLength(1));

      if (scenario.expected.cardState === "expired") {
        const stalePill = await screen.findByText("已失效");
        expect(stalePill).toHaveAttribute("data-interaction-stale");
        expect(screen.queryByText("未送达")).not.toBeInTheDocument();
        expect(document.querySelector("[data-interaction-failure]")).toBeNull();
        expect(screen.queryByText(/^NOTICE:/)).not.toBeInTheDocument();
        const disabledBtn =
          kind === "approval"
            ? screen.getByRole("button", { name: "允许一次" })
            : screen.getByRole("button", { name: "方案 A" });
        expect(disabledBtn).toBeDisabled();
        fireEvent.click(disabledBtn);
        expect(submissions).toHaveLength(1 + scenario.expected.automaticRetries);
      } else if (scenario.expected.cardState === "handled-elsewhere") {
        const stalePill = await screen.findByText("已在别处处理");
        expect(stalePill).toHaveAttribute("data-interaction-stale");
        expect(screen.queryByText("未送达")).not.toBeInTheDocument();
        expect(document.querySelector("[data-interaction-failure]")).toBeNull();
        expect(screen.queryByText(/^NOTICE:/)).not.toBeInTheDocument();
        const disabledBtn =
          kind === "approval"
            ? screen.getByRole("button", { name: "允许一次" })
            : screen.getByRole("button", { name: "方案 A" });
        expect(disabledBtn).toBeDisabled();
        expect(submissions).toHaveLength(1 + scenario.expected.automaticRetries);
      } else if (scenario.expected.cardState === "not-delivered") {
        const failureAlert = await screen.findByRole("alert");
        expect(failureAlert).toHaveTextContent("未送达");
        expect(failureAlert).toHaveAttribute("data-interaction-failure");
        expect(screen.queryByText("已失效")).not.toBeInTheDocument();
        expect(screen.queryByText("已在别处处理")).not.toBeInTheDocument();
        expect(submissions).toHaveLength(1 + scenario.expected.automaticRetries);

        // Retryable manually with a fresh requestId.
        const retryButton =
          kind === "approval"
            ? screen.getByRole("button", { name: "允许一次" })
            : screen.getByRole("button", { name: "方案 A" });
        expect(retryButton).toBeEnabled();
        fireEvent.click(retryButton);
        await waitFor(() => expect(submissions).toHaveLength(2));
        expect(submissions[1]?.requestId).toBeTruthy();
        expect(submissions[1]?.requestId).not.toBe(submissions[0]?.requestId);
      } else {
        // outcome_unknown: reconcile-only, NEVER shows "未送达", options locked, 0 automatic retries.
        await waitFor(() => {
          const lockedButton =
            kind === "approval"
              ? screen.getByRole("button", { name: "允许一次" })
              : screen.getByRole("button", { name: "方案 A" });
          expect(lockedButton).toBeDisabled();
        });
        expect(screen.queryByText("未送达")).not.toBeInTheDocument();
        expect(document.querySelector("[data-interaction-failure]")).toBeNull();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(submissions).toHaveLength(1 + scenario.expected.automaticRetries);
      }
    },
  );

  it.each(["desktop", "web"] as const)(
    "keeps an interaction_expired card visible as a dimmed ghost for 5 seconds then removes it on %s",
    async (surface) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const expiredScenario = scenarios.find((s) => s.id === "expired-state-changed")!;
      await mountScenario("question", expiredScenario, { surface });

      fireEvent.click(screen.getByRole("button", { name: "方案 A" }));

      const stalePill = await screen.findByText("已失效");
      expect(stalePill).toHaveAttribute("data-interaction-stale");
      expect(screen.queryByText("未送达")).not.toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(4900);
      });
      expect(screen.getByText("已失效")).toBeVisible();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(screen.queryByRole("region", { name: "有问题待回答" })).not.toBeInTheDocument();
    },
  );

  it("never shows '未送达' when outcome_unknown transitions through checking to unconfirmed", async () => {
    const unknownScenario = scenarios.find((s) => s.id === "outcome-unknown")!;
    const { submissions } = await mountScenario("question", unknownScenario, {
      keepReceiptPending: false,
    });

    fireEvent.click(screen.getByRole("button", { name: "方案 A" }));

    await waitFor(() => expect(screen.getByText("结果未确认")).toBeVisible());
    expect(screen.queryByText("未送达")).not.toBeInTheDocument();
    expect(document.querySelector("[data-interaction-failure]")).toBeNull();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "方案 A" })).toBeDisabled();
    expect(submissions).toHaveLength(1);
  });

  it("never passes '未送达' from SessionInteractionDock when notice is uncertain", async () => {
    const control = vi.fn().mockResolvedValue(undefined);
    const live: Live = {
      sessionId: "session",
      executionMode: "dsh-follower",
      status: "awaiting-input",
      revision: 2,
      sendEnabled: false,
      stopEnabled: true,
      approvals: [],
      questions: [sampleQuestion],
    };
    const access: Access = {
      status: "approved",
      protocolVersion: 2,
      bootId: "host-boot",
      csrfToken: "test",
      experimentalEnabled: true,
      device: {
        id: "desktop-device",
        name: "Desktop",
        send: true,
        approve: true,
        accessMode: "full",
      },
    };
    render(
      <SessionInteractionDock
        session={{
          selected: "session",
          locale: "zh-CN",
          busy: false,
          online: true,
          controlReady: true,
          canStop: true,
          access,
          live,
          notice: "uncertain",
          noticeSource: "answer",
          setModal: vi.fn(),
          control,
        }}
        agent="DeepSeek Harness"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "方案 A" }));
    await waitFor(() => expect(control).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("未送达")).not.toBeInTheDocument();
    expect(document.querySelector("[data-interaction-failure]")).toBeNull();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
