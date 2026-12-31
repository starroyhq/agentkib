// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import { sessionControlRefusalReason } from "@agentkib/session-ui";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { createDesktopConversationClient } from "@/core/conversation-bridge";
import { render } from "@/features/sessions/conversation/desktop-reader-test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionReason } from "../../session-copy";
import { SessionReader } from "./desktop-session-reader";
import type { SessionController } from "../../desktop-session-controller";
const state = vi.hoisted(() => ({ session: {} as SessionController }));
vi.mock("../../desktop-session-context", () => ({
  useSession: () => {
    const [message, setMessage] = useState("");
    return { ...state.session, message, setMessage };
  },
}));
vi.mock("./desktop-session-operations", () => ({ DesktopSessionOperations: () => null }));
vi.mock("@agentkib/session-ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@agentkib/session-ui")>()),
  useSessionPanels: () => null,
  SessionTranscript: () => null,
}));
vi.mock("../../context-usage", () => ({ ContextUsageGauge: () => null }));
const live = (patch: Record<string, unknown>) =>
  ({
    sessionId: "s",
    executionMode: "devin-print",
    status: "idle",
    revision: 3,
    sendEnabled: true,
    approvals: [],
    questions: [],
    reason: null,
    ...patch,
  }) as unknown as SessionController["live"];
beforeEach(() => {
  state.session = {
    selected: "s",
    current: { id: "s", agent: "devin" },
    locale: "en-US",
    online: true,
    controlReady: true,
    canSend: true,
    busy: false,
    scroll: { current: null },
    t: { message: "Message", send: "Send", stop: "Stop" },
    control: vi.fn(),
    runSessionAction: vi.fn(),
    page: { events: [], warnings: [] },
    access: {
      status: "approved",
      protocolVersion: 2,
      experimentalEnabled: true,
      device: { send: true },
    },
    live: live({}),
  } as unknown as SessionController;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
// The reader says where the read state syncs as well; the composer's notice is one of them.
const notices = () =>
  screen
    .getAllByRole("status")
    .map((node) => node.textContent ?? "")
    .join("\n");

describe("Devin composer notices", () => {
  it.each([false, true])(
    "uses the desktop Project Agent bridge with protected resume support %s",
    async (supported) => {
      const conversationRequest = vi.fn().mockResolvedValue({
        status: 404,
        body: { error: "not_found", controlOutcome: "not-dispatched" },
      });
      const resumeGuard = {
        version: 1,
        pauseId: "7e265d9a-fc76-4cea-9144-d0ef0c09c89d",
        context: "c".repeat(64),
      };
      let resumed = false;
      const projectAgentRequest = vi.fn(async ({ operation }: { operation: string }) => {
        if (operation === "lead-resume-if-paused") {
          resumed = true;
          return { resumeOutcome: "applied" };
        }
        expect(operation).toBe("lead-status");
        return {
          ...(supported && { resumeGuardVersion: 1 }),
          lead: {
            sessionId: "s",
            paused: !resumed,
            reason: resumed ? null : "user-paused",
            workers: [{ sessionId: "worker", name: "Worker" }],
            scope: { workspaceIds: ["workspace"] },
            ...(supported && !resumed && { resumeGuard }),
          },
        };
      });
      vi.stubGlobal("desktopConversation", { request: conversationRequest });
      vi.stubGlobal("agentkibDesktop", { claude: { request: projectAgentRequest } });
      const refresh = vi.fn().mockResolvedValue(undefined);
      state.session = {
        ...state.session,
        client: createDesktopConversationClient(),
        current: {
          ...state.session.current!,
          orchestration: { role: "lead", workers: 1, paused: true, reason: "user-paused" },
        },
        refresh,
      };

      render(<SessionReader />);
      await act(async () => {});
      const read = { operation: "lead-status", sessionId: "s" };
      expect(projectAgentRequest).toHaveBeenCalledExactlyOnceWith(read);
      if (!supported) {
        expect(
          screen.getByText("Update AgentKib on the host to resume delegation here."),
        ).toBeVisible();
        expect(screen.queryByRole("button", { name: "Resume delegation" })).toBeNull();
        expect(refresh).not.toHaveBeenCalled();
        return;
      }
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Resume delegation" }));
      });

      expect(projectAgentRequest.mock.calls).toEqual([
        [read],
        [read],
        [
          {
            operation: "lead-resume-if-paused",
            sessionId: "s",
            expectedPauseId: resumeGuard.pauseId,
            expectedContext: resumeGuard.context,
          },
        ],
        [read],
      ]);
      expect(conversationRequest).not.toHaveBeenCalledWith(
        "managed/project-agent",
        expect.anything(),
      );
      expect(refresh).toHaveBeenCalledExactlyOnceWith(true, true);
    },
  );

  it.each([false, true])(
    "keeps Devin's composer usable without quota controls (%s)",
    (scheduled) => {
      const resetsAt = scheduled ? Date.now() + 3_600_000 : null;
      const usageLimit = {
        agent: "devin",
        resetsAt,
        kind: "weekly",
        scope: null,
        message: "Your weekly usage quota has been exhausted.",
        continueAt: resetsAt,
        manual: scheduled ? null : "reset-unknown",
        autoContinues: 0,
      };
      state.session.live = live({ usageLimit });
      render(<SessionReader />);
      const input = screen.getByRole("textbox", { name: "Message" });
      expect(input).toHaveAttribute("placeholder", "Message");
      fireEvent.change(input, {
        target: { value: "A new message" },
      });
      expect(screen.queryByText(/limit|continue.*reset/i)).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: /continue automatically/i }),
      ).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: /^Send$/ })).toBeEnabled();
    },
  );

  it.each([
    ["unsupported-model", "full"],
    ["unsupported-effort", "full"],
    ["unsupported_model", "full"],
    ["unsupported_effort", "full"],
    ["unsupported_permission_mode", "full"],
    ["unsupported-service-tier", "full"],
    ["session-open-elsewhere", "full"],
    ["unsupported-model", undefined],
  ] as const)(
    "shows the current send refusal %s once even with an earlier quota warning (access %s)",
    (reason, accessMode) => {
      state.session.client = createDesktopConversationClient();
      state.session.access!.device!.accessMode = accessMode;
      state.session.live = live({
        usageLimit: {
          agent: "devin",
          resetsAt: null,
          continueAt: null,
          manual: "reset-unknown",
          message: "Your daily usage quota has been exhausted.",
        },
      });
      const { rerender } = render(<SessionReader />);
      const input = screen.getByRole("textbox", { name: "Message" });
      fireEvent.change(input, { target: { value: "Keep this draft" } });
      state.session.notice = "notDispatched";
      state.session.noticeSource = "send";
      const expected = reason === "unsupported_permission_mode" ? reason : reason.replace("_", "-");
      state.session.noticeReason = sessionControlRefusalReason("devin", reason);
      expect(state.session.noticeReason).toBe(expected);
      rerender(<SessionReader />);
      expect(screen.getAllByText(sessionReason("en-US", expected).text)).toHaveLength(1);
      expect(input).toHaveValue("Keep this draft");
      expect(state.session.control).not.toHaveBeenCalled();
    },
  );

  it("uses feedback for the current turn without carrying recovery across sessions or providers", () => {
    state.session.live = live({
      feedback: [{ code: "devin-login-required" }],
      reason: "devin-run-stopped",
    });
    const { rerender } = render(<SessionReader />);
    const login = "Log in to Devin CLI in a terminal";
    expect(screen.getByRole("button", { name: login })).toBeInTheDocument();

    state.session.live = live({
      sessionId: "other",
      feedback: [{ code: "devin-login-required" }],
    });
    rerender(<SessionReader />);
    expect(screen.queryByRole("button", { name: login })).not.toBeInTheDocument();

    state.session.current = { ...state.session.current!, agent: "claude-code" };
    state.session.live = live({
      executionMode: "claude-managed",
      feedback: [{ code: "devin-login-required" }],
    });
    rerender(<SessionReader />);
    expect(screen.queryByRole("button", { name: login })).not.toBeInTheDocument();
  });

  it("explains a turn whose Devin CLI process was ended", () => {
    state.session.live = live({ reason: "devin-run-stopped" });
    render(<SessionReader />);
    expect(notices()).toContain(sessionReason("en-US", "devin-run-stopped").text);
  });
});
