// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { useLayoutEffect, useReducer } from "react";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  WebClient,
  type Access,
  type ConversationClientBridge,
  type ConversationCatalog,
  type ConversationEventPage,
  type Live,
  type SessionStreamHandlers,
} from "@agentkib/web-client";
import {
  ONLINE_DEGRADATION_FAILURE_THRESHOLD,
  ONLINE_DEGRADATION_WINDOW_MS,
  ONLINE_FAILURE_COALESCE_MS,
  SessionReader,
  createOnlineDegradationTracker,
  webLayoutCopy,
} from "@agentkib/session-ui";
import { render } from "../../desktop-reader-test-utils";
import { useSessionController, type SessionController } from "../../desktop-session-controller";

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const page = (text: string, id = text, nextCursor?: string): ConversationEventPage => ({
  events: [{ id, kind: "agent-message", content: text, attachment_count: 0, truncated: false }],
  warnings: [],
  ...(nextCursor ? { next_cursor: nextCursor } : {}),
});

const live = (sessionId = "first", revision = 1): Live => ({
  sessionId,
  revision,
  status: "idle",
  executionMode: "claude-managed",
  sendEnabled: true,
  approvals: [],
  questions: [],
});

async function mountDesktopConversation(
  sessionIds: readonly string[] = ["first", "second"],
  accessOverrides: Partial<Access> = {},
  agent: "claude-code" | "antigravity" | "codex" = "claude-code",
  observeDirectory = false,
) {
  const streams = new Map<string, SessionStreamHandlers>();
  const closeStream = vi.fn<(id: string) => void>();
  const catalog: ConversationCatalog = {
    indexEnabled: true,
    complete: true,
    sessions: sessionIds.map((sessionId) => ({
      id: sessionId,
      agent,
      workspace_id: "workspace",
      availability: "readable",
      archived: false,
      sidechain: false,
    })),
  };
  let receiveCatalog: ((value: ConversationCatalog) => void) | undefined;
  const observeCatalog = (receive: NonNullable<typeof receiveCatalog>) => {
    receiveCatalog = receive;
    return () => {
      receiveCatalog = undefined;
    };
  };
  const bridge: ConversationClientBridge = {
    async request<Result>(path: string) {
      const operation = path.split("?")[0];
      const id = new URLSearchParams(path.split("?")[1]).get("sessionId") ?? "";
      const result =
        operation === "access"
          ? {
              status: "approved",
              protocolVersion: 2,
              csrfToken: "synthetic",
              bootId: "boot",
              experimentalEnabled: true,
              device: { id: "test", send: true, approve: true, manage: true },
              ...accessOverrides,
            }
          : operation === "catalog"
            ? catalog
            : operation === "events"
              ? page(`${id} history`)
              : operation === "live"
                ? live(id)
                : {};
      return result as Result;
    },
    stream(id, handlers) {
      streams.set(id, handlers);
      return () => {
        closeStream(id);
        if (streams.get(id) === handlers) streams.delete(id);
      };
    },
    uploadAttachment: vi.fn(),
  };

  const client = new WebClient(undefined, { type: "same-origin" }, bridge);
  const currentRef: { current: SessionController | undefined } = { current: undefined };
  let remountReader: () => void;

  function Harness() {
    const controller = useSessionController({
      client,
      embedded: true,
      observeCatalog: observeDirectory ? observeCatalog : undefined,
    });
    const [readerKey, remount] = useReducer((key: number) => key + 1, 0);
    useLayoutEffect(() => {
      currentRef.current = controller;
      remountReader = remount;
    }, [controller, remount]);
    return (
      <SessionReader
        key={readerKey}
        session={controller}
        agent="Claude Code"
        addContextLabel="Add context"
        explainReason={(reason) => reason}
        composerBanner={false}
        queue={{}}
        Transcript={() => null}
        Operations={() => null}
        Composer={() => null}
        ContextUsage={() => null}
      />
    );
  }

  render(<Harness />);
  const controller = () => currentRef.current!;
  await waitFor(() => expect(controller().sessions).toHaveLength(sessionIds.length));

  const emit = (
    seq: number,
    type = "snapshot",
    payload: unknown = { live: live() },
    sessionId = "first",
  ) =>
    act(() => {
      streams.get(sessionId)!.event(
        "session-event",
        JSON.stringify({
          protocolVersion: 2,
          subscriptionId: sessionId,
          sessionId,
          runtimeBootId: "runtime",
          epoch: "epoch",
          seq,
          cursor: `cursor-${seq}`,
          type,
          payload,
        }),
      );
    });

  const ready = (seq: number, sessionId = "first") =>
    act(() => {
      streams.get(sessionId)!.event("session-ready", JSON.stringify({ cursor: `cursor-${seq}` }));
    });

  const disconnect = (sessionId = "first") =>
    act(() => {
      streams.get(sessionId)!.error();
    });

  const openFirstOnline = async () => {
    await act(async () => {
      await controller().choose("first");
    });
    emit(0, "snapshot", { live: live("first") }, "first");
    ready(0, "first");
    expect(controller().online).toBe(true);
    expect(controller().controlReady).toBe(true);
  };

  const bannerText = () => webLayoutCopy[controller().locale].connectionLost;

  return {
    client,
    streams,
    closeStream,
    controller,
    emit,
    ready,
    disconnect,
    openFirstOnline,
    bannerText,
    remountReader: () => act(() => remountReader()),
    publishExternalTurn: (externalTurn: ConversationCatalog["sessions"][number]["externalTurn"]) =>
      act(() => {
        receiveCatalog!({
          ...catalog,
          sessions: catalog.sessions.map((row) =>
            row.id === "first" ? { ...row, externalTurn } : row,
          ),
        });
      }),
  };
}

it("renders the selected desktop session's ACP plan and replaces it on live updates", async () => {
  const host = await mountDesktopConversation(["first", "second"], {}, "antigravity");
  await host.openFirstOnline();
  const turnId = "acp-turn";
  const plan: NonNullable<Live["planProgress"]> = {
    turnId,
    currentStepId: "testing",
    steps: [
      { id: "prepare", text: "Check the workspace", status: "completed" },
      { id: "testing", text: "Run targeted tests", status: "in_progress" },
      { id: "report", text: "Summarize results", status: "pending" },
    ],
  };
  host.emit(1, "state", {
    status: "running",
    executionMode: "acp-managed",
    turnId,
    revision: 2,
    planProgress: plan,
  });

  expect(screen.getAllByRole("listitem").map((row) => row.firstElementChild?.textContent)).toEqual(
    plan.steps.map((step) => step.text),
  );
  expect(screen.getByText("Run targeted tests").closest("li")).toHaveAttribute(
    "aria-current",
    "step",
  );

  const user = userEvent.setup();
  const summary = screen.getByText("1/3").closest("summary")!;
  const panel = summary.parentElement!;
  expect(panel).toHaveAttribute("open");
  await user.click(summary);
  expect(panel).not.toHaveAttribute("open");

  const completed = { id: "report", text: "Verification finished", status: "completed" } as const;
  host.emit(2, "state", {
    revision: 3,
    planProgress: { turnId, currentStepId: null, steps: [completed] },
  });
  expect(screen.queryByText("Run targeted tests")).toBeNull();
  expect(screen.getByText("1/1").closest("details")).toBe(panel);
  expect(panel).not.toHaveAttribute("open");
  await user.click(screen.getByText("1/1"));
  expect(screen.getByText(completed.text)).toBeVisible();
  host.emit(3, "state", { revision: 4, status: "idle", turnId: null, completedTurnId: turnId });
  expect(screen.getByText(completed.text)).toBeVisible();
  await user.click(screen.getByText("1/1"));
  expect(panel).not.toHaveAttribute("open");

  host.emit(4, "state", { revision: 5, status: "running", turnId: "next-turn" });
  expect(screen.queryByText(completed.text)).toBeNull();
  host.emit(5, "state", { revision: 6, planProgress: { ...plan, turnId: "next-turn" } });
  expect(screen.getByText("Run targeted tests")).toBeVisible();
  host.emit(6, "state", {
    revision: 7,
    planProgress: { ...plan, turnId: "next-turn", truncated: true },
  });
  expect(screen.getByText("部分计划内容未显示")).toBeVisible();
  expect(screen.queryByText("1/3")).toBeNull();
  host.emit(7, "state", {
    revision: 8,
    planProgress: { turnId: "next-turn", currentStepId: null, steps: [] },
  });
  expect(screen.queryByText("本轮计划")).toBeNull();
  host.emit(8, "state", { revision: 9, planProgress: { ...plan, turnId: "next-turn" } });
  expect(screen.getByText("Run targeted tests")).toBeVisible();
  host.emit(9, "state", { revision: 10, planProgress: null });
  expect(screen.queryByText("Run targeted tests")).toBeNull();

  host.emit(10, "state", { revision: 11, planProgress: { ...plan, turnId: "next-turn" } });
  expect(screen.getByText("Run targeted tests")).toBeVisible();
  await act(async () => {
    await host.controller().choose("second");
  });
  expect(screen.queryByText("Run targeted tests")).toBeNull();
});

it.each(["directory only", "live then directory", "reader remount"])(
  "keeps the previous Claude plan withdrawn after an external turn ends (%s)",
  async (completion) => {
    const host = await mountDesktopConversation(["first"], {}, "claude-code", true);
    await host.openFirstOnline();
    const managedPlan: NonNullable<Live["planProgress"]> = {
      turnId: "managed-turn",
      currentStepId: "managed-step",
      steps: [{ id: "managed-step", text: "Earlier managed task", status: "in_progress" }],
    };
    host.emit(1, "state", {
      revision: 2,
      status: "running",
      turnId: managedPlan.turnId,
      planProgress: managedPlan,
    });
    expect(screen.getByText("Earlier managed task")).toBeVisible();
    host.emit(2, "state", { revision: 3, status: "idle" });
    expect(screen.getByText("Earlier managed task")).toBeVisible();
    host.emit(3, "state", {
      revision: 4,
      turnId: null,
      executionLocation: "external",
      ownershipReason: "owner-opened-elsewhere",
    });
    host.publishExternalTurn({ status: "running", startedAt: "2027-01-01T00:00:00.000Z" });

    expect(screen.getByRole("status")).toHaveAttribute("data-session-turn-status", "running");
    expect(host.controller().live?.planProgress).toEqual(managedPlan);
    expect(screen.queryByText("Earlier managed task")).toBeNull();

    let seq = 4;
    if (completion === "live then directory") {
      host.emit(seq++, "state", {
        revision: 5,
        status: "idle",
        ownershipReason: "claude-owner-busy",
      });
    }
    host.publishExternalTurn(null);
    if (completion === "reader remount") host.remountReader();
    expect(host.controller().online).toBe(true);
    expect(host.controller().live?.planProgress).toEqual(managedPlan);
    expect(document.querySelector('[data-session-turn-status="running"]')).toBeNull();
    expect.soft(screen.queryByText("Earlier managed task")).toBeNull();

    host.emit(seq, "state", {
      revision: 6,
      status: "running",
      executionLocation: "agentkib",
      ownershipReason: null,
      turnId: "next-managed-turn",
      planProgress: {
        turnId: "next-managed-turn",
        currentStepId: "next-step",
        steps: [{ id: "next-step", text: "Verified new task", status: "in_progress" }],
      },
    });
    expect(screen.getByText("Verified new task")).toBeVisible();
    expect(screen.queryByText("Earlier managed task")).toBeNull();
  },
);

it.each(["away", "reattach only", "already observed", "same turn"])(
  "uses the authoritative idle turn when reattaching a Claude plan (%s)",
  async (window) => {
    const host = await mountDesktopConversation(["first", "second"], {}, "claude-code", true);
    const oldTask = "Work from the earlier Claude turn";
    const oldPlan: NonNullable<Live["planProgress"]> = {
      turnId: "first-turn",
      currentStepId: "first-step",
      steps: [{ id: "first-step", text: oldTask, status: "in_progress" }],
    };
    const oldTerminal = { ...live("first", 2), turnId: oldPlan.turnId, planProgress: oldPlan };
    const takenOver = {
      ...oldTerminal,
      revision: 3,
      turnId: null,
      executionLocation: "external",
      ownershipReason: "owner-opened-elsewhere",
    };
    const publishRunning = () =>
      host.publishExternalTurn({ status: "running", startedAt: "2027-01-01T00:00:00.000Z" });
    await host.openFirstOnline();
    host.emit(1, "state", oldTerminal);
    expect(screen.getByText(oldTask)).toBeVisible();

    if (window === "already observed") {
      host.emit(2, "state", takenOver);
      publishRunning();
      expect(screen.queryByText(oldTask)).toBeNull();
    }
    await act(async () => host.controller().choose("second"));
    const otherPlan: NonNullable<Live["planProgress"]> = {
      turnId: "second-turn",
      currentStepId: null,
      steps: [{ id: "second-step", text: "Independent work in B", status: "pending" }],
    };
    host.emit(
      0,
      "snapshot",
      { live: { ...live("second"), turnId: otherPlan.turnId, planProgress: otherPlan } },
      "second",
    );
    host.ready(0, "second");
    expect(screen.getByText("Independent work in B")).toBeVisible();
    expect(screen.queryByText(oldTask)).toBeNull();
    if (window === "away") publishRunning();
    if (window === "away" || window === "already observed") host.publishExternalTurn(null);
    expect(screen.getByText("Independent work in B")).toBeVisible();

    await act(async () => host.controller().choose("first"));
    host.emit(3, "snapshot", {
      live:
        window === "same turn"
          ? oldTerminal
          : { ...takenOver, revision: 4, ownershipReason: "claude-owner-busy" },
    });
    host.ready(3);
    expect(host.controller().online).toBe(true);
    expect(host.controller().live?.planProgress).toEqual(oldPlan);
    expect(host.controller().live?.turnId).toBe(window === "same turn" ? oldPlan.turnId : null);
    expect(screen.queryByText("Independent work in B")).toBeNull();
    const assertPlan = () => {
      if (window === "same turn") expect(screen.getByText(oldTask)).toBeVisible();
      else expect(screen.queryByText(oldTask)).toBeNull();
    };
    assertPlan();
    host.remountReader();
    assertPlan();

    host.emit(4, "state", {
      ...live("first", 5),
      status: "running",
      turnId: "new-turn",
      planProgress: {
        turnId: "new-turn",
        currentStepId: "new-step",
        steps: [{ id: "new-step", text: "Plan for the new Claude turn", status: "in_progress" }],
      },
    });
    expect(screen.queryByText(oldTask)).toBeNull();
    expect(screen.getByText("Plan for the new Claude turn").closest("li")).toHaveAttribute(
      "aria-current",
      "step",
    );
  },
);

const matrixPlan: NonNullable<Live["planProgress"]> = {
  turnId: "matrix-turn",
  currentStepId: "matrix-step",
  steps: [{ id: "matrix-step", text: "Inspect the matrix plan", status: "in_progress" }],
};

const planMatrix = [
  {
    round: "running",
    process: "resident",
    status: "running",
    turnId: matrixPlan.turnId,
    expected: "current",
  },
  {
    round: "running",
    process: "retired",
    status: "outcome-unknown",
    turnId: matrixPlan.turnId,
    expected: "hidden",
  },
  {
    round: "completed",
    process: "resident",
    status: "idle",
    turnId: matrixPlan.turnId,
    expected: "last",
  },
  {
    round: "completed",
    process: "retired",
    status: "idle",
    turnId: matrixPlan.turnId,
    expected: "last",
  },
  {
    round: "external ended",
    process: "resident",
    status: "idle",
    turnId: null,
    expected: "hidden",
  },
  {
    round: "external ended",
    process: "retired",
    status: "idle",
    turnId: matrixPlan.turnId,
    expected: "hidden",
  },
  { round: "unowned", process: "resident", status: "idle", turnId: null, expected: "hidden" },
  { round: "unowned", process: "retired", status: "idle", turnId: null, expected: "hidden" },
] as const;

it.each(planMatrix)(
  "applies the plan visibility contract for $round and $process in all three views",
  async ({ round, process, status, turnId, expected }) => {
    const state = {
      ...live("first", 3),
      status,
      turnId,
      activity: status === "outcome-unknown" ? "compacting" : null,
      executionLocation: process === "resident" ? "agentkib" : null,
      ownershipReason: round === "external ended" ? "claude-owner-busy" : null,
      planProgress: round === "external ended" && process === "retired" ? null : matrixPlan,
    };
    const assertPlan = () => {
      const step = screen.queryByText("Inspect the matrix plan");
      if (expected === "hidden") {
        expect(step).toBeNull();
        return;
      }
      expect(step).toBeVisible();
      expect(screen.getByText(expected === "current" ? "本轮计划" : "上一轮计划")).toBeVisible();
      if (expected === "current")
        expect(step?.closest("li")).toHaveAttribute("aria-current", "step");
      else expect(step?.closest("li")).not.toHaveAttribute("aria-current");
    };

    const host = await mountDesktopConversation(["first", "second"]);
    await host.openFirstOnline();
    host.emit(1, "state", state);
    assertPlan();

    if (round === "external ended") {
      // Before A's external turn, the ordinary idle plan is valid even if its process retired.
      host.emit(2, "state", {
        ...state,
        ownershipReason: null,
        turnId: matrixPlan.turnId,
        planProgress: matrixPlan,
      });
      expect(screen.getByText("Inspect the matrix plan")).toBeVisible();
    }
    await act(async () => host.controller().choose("second"));
    const otherPlan = {
      ...matrixPlan,
      steps: [{ ...matrixPlan.steps[0]!, text: "Independent plan in B" }],
    };
    host.emit(
      0,
      "snapshot",
      {
        live: {
          ...live("second", 3),
          status: "running",
          turnId: otherPlan.turnId,
          planProgress: otherPlan,
        },
      },
      "second",
    );
    host.ready(0, "second");
    expect(screen.getByText("Independent plan in B")).toBeVisible();
    expect(screen.queryByText("Inspect the matrix plan")).toBeNull();

    const parked = host.streams.get("first");
    if (round === "external ended") host.emit(3, "snapshot", { live: state });
    await act(async () => host.controller().choose("first"));
    expect(host.streams.get("first")).toBe(parked);
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText("Independent plan in B")).toBeNull();
    assertPlan();

    cleanup();
    const reattached = await mountDesktopConversation(["first", "second"]);
    await act(async () => reattached.controller().choose("first"));
    reattached.emit(0, "snapshot", { live: state });
    reattached.ready(0);
    expect(reattached.controller().online).toBe(true);
    expect(screen.queryByText("Independent plan in B")).toBeNull();
    assertPlan();
  },
);

it.each(["codex-managed", "codex-follower"] as const)(
  "keeps the host-confirmed %s plan accessible after completion and a fresh view",
  async (executionMode) => {
    const active = {
      ...live("first", 2),
      executionMode,
      executionLocation: executionMode === "codex-follower" ? "external" : "agentkib",
      status: "running",
      turnId: matrixPlan.turnId,
      planProgress: matrixPlan,
    };
    const completed = {
      ...active,
      revision: 3,
      status: "idle",
      turnId: null,
      planProgress: {
        ...matrixPlan,
        currentStepId: null,
        steps: [{ ...matrixPlan.steps[0]!, status: "completed" }],
      },
    };
    const first = await mountDesktopConversation(["first", "second"], {}, "codex");
    await first.openFirstOnline();
    first.emit(1, "state", active);
    expect(screen.getByText("Inspect the matrix plan").closest("li")).toHaveAttribute(
      "aria-current",
      "step",
    );
    first.emit(2, "state", completed);
    expect(screen.getByText("Inspect the matrix plan")).toBeVisible();
    expect(screen.getByText("1/1")).toBeVisible();
    await act(async () => first.controller().choose("second"));
    expect(screen.queryByText("Inspect the matrix plan")).toBeNull();

    cleanup();
    const fresh = await mountDesktopConversation(["first", "second"], {}, "codex");
    await act(async () => fresh.controller().choose("first"));
    fresh.emit(0, "snapshot", { live: completed });
    fresh.ready(0);
    expect(screen.getByText("Inspect the matrix plan")).toBeVisible();
    expect(screen.getByText("上一轮计划")).toBeVisible();
    expect(screen.getByText("Inspect the matrix plan").closest("li")).not.toHaveAttribute(
      "aria-current",
    );

    fresh.emit(1, "state", { ...completed, revision: 4, status: "running", turnId: "new-turn" });
    expect(screen.queryByText("Inspect the matrix plan")).toBeNull();
    fresh.emit(2, "state", { revision: 5, status: "idle", turnId: null, planProgress: null });
    expect(screen.queryByText("上一轮计划")).toBeNull();
  },
);

describe("session online sustained-evidence degradation (desktop)", () => {
  it("keeps online true with zero banner flash on a 9ms fast-fail followed by 500ms retry recovery", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    vi.spyOn(host.client, "live").mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          setTimeout(() => reject(new ApiError(500, "transient_read_error")), 9);
        }),
    );

    let firstRefresh!: Promise<void>;
    act(() => {
      firstRefresh = host.controller().refresh(false);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9);
      await firstRefresh;
    });

    // Transient single failure must not immediately flip online to false.
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Retry succeeds within 500ms: failure evidence clears and banner never appears.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);
    expect(host.controller().error).toBe(false);

    // Advancing well beyond both the 2s banner delay and 8s degradation window stays online.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("coalesces three truly overlapping in-flight live rejections under the same generation without degrading online", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    const live1 = deferred<Live>();
    const live2 = deferred<Live>();
    const live3 = deferred<Live>();
    const liveSpy = vi
      .spyOn(host.client, "live")
      .mockReturnValueOnce(live1.promise)
      .mockReturnValueOnce(live2.promise)
      .mockReturnValueOnce(live3.promise);

    // Launch three genuinely overlapping refresh flights under the same generation so all three
    // live RPCs are concurrently in flight and each rejection enters the degradation tracker.
    let flight1!: Promise<void>;
    let flight2!: Promise<void>;
    let flight3!: Promise<void>;
    act(() => {
      flight1 = host.controller().refresh(false);
      flight2 = host.controller().refresh(false);
      flight3 = host.controller().refresh(false);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(liveSpy).toHaveBeenCalledTimes(3);

    // Interleave all three rejections within 9ms -> coalesced into 1 failure wave.
    await act(async () => {
      live1.reject(new ApiError(503, "overlapping_live_1"));
      await vi.advanceTimersByTimeAsync(4);
      live2.reject(new ApiError(503, "overlapping_live_2"));
      await vi.advanceTimersByTimeAsync(5);
      live3.reject(new ApiError(503, "overlapping_live_3"));
      await Promise.all([flight1, flight2, flight3]);
    });

    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Recovery within 500ms clears failure evidence and keeps online indefinitely.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      await host.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("treats probe operation_busy as bounded inconclusive: neither masks subsequent failure nor counts as a connectivity wave", async () => {
    // Subcase A: single 503 -> probe returns operation_busy -> then host dies persistently -> MUST degrade.
    const hostA = await mountDesktopConversation();
    await hostA.openFirstOnline();
    vi.useFakeTimers();

    vi.spyOn(hostA.client, "live")
      .mockRejectedValueOnce(new ApiError(503, "initial_503"))
      .mockRejectedValueOnce(new ApiError(409, "operation_busy"))
      .mockRejectedValue(new ApiError(503, "persistent_503_after_busy"));

    await act(async () => {
      await hostA.controller().refresh(false);
    });
    expect(hostA.controller().online).toBe(true);

    // At t=1,000ms probe #1 returns operation_busy (inconclusive: keeps window open, schedules follow-up).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(hostA.controller().online).toBe(true);

    // Subsequent follow-up probes encounter persistent 503 -> degrades well before 8s (never 60s fake-online).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(hostA.controller().online).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText(hostA.bannerText())).toBeVisible();

    cleanup();
    vi.useRealTimers();

    // Subcase B: alternating [user live 503, probe operation_busy] across 3 rounds -> MUST degrade on wave 3.
    const hostB = await mountDesktopConversation();
    await hostB.openFirstOnline();
    vi.useFakeTimers();

    const liveB = vi
      .spyOn(hostB.client, "live")
      .mockRejectedValueOnce(new ApiError(503, "round_1_503"))
      .mockRejectedValueOnce(new ApiError(409, "operation_busy"))
      .mockRejectedValueOnce(new ApiError(503, "round_2_503"))
      .mockRejectedValueOnce(new ApiError(409, "operation_busy"))
      .mockRejectedValueOnce(new ApiError(503, "round_3_503"));

    await act(async () => {
      await hostB.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(hostB.controller().online).toBe(true);

    await act(async () => {
      await hostB.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(hostB.controller().online).toBe(true);

    await act(async () => {
      await hostB.controller().refresh(false);
    });
    expect(liveB).toHaveBeenCalledTimes(5);
    expect(hostB.controller().online).toBe(false);

    cleanup();
    vi.useRealTimers();

    // Subcase C: single 503 -> probe #1 busy -> follow-up probe #2 succeeds -> clears window and stays online.
    const hostC = await mountDesktopConversation();
    await hostC.openFirstOnline();
    vi.useFakeTimers();

    vi.spyOn(hostC.client, "live")
      .mockRejectedValueOnce(new ApiError(503, "single_503"))
      .mockRejectedValueOnce(new ApiError(409, "operation_busy"))
      .mockResolvedValueOnce(live("first", 2));

    await act(async () => {
      await hostC.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(hostC.controller().online).toBe(true);
    expect(screen.queryByText(hostC.bannerText())).toBeNull();
  });

  it("does not degrade a cold switch whose selection read and refresh explicitly return operation_busy", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    vi.spyOn(host.client, "live").mockRejectedValue(new ApiError(409, "operation_busy"));

    await act(async () => {
      await host.controller().choose("second");
    });
    expect(host.controller().selected).toBe("second");
    expect(host.controller().online).toBe(true);
    expect(host.controller().controlReady).toBe(false);

    // Explicit reservation contention with zero connectivity errors must never trigger the 8s watchdog.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(host.controller().online).toBe(true);
    expect(host.controller().controlReady).toBe(false);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("enforces a single shared 8s hard deadline when a cold switch rejects late and caps unsettled physical probes", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    const lateLive = deferred<Live>();
    const neverSettles = () => new Promise<never>(() => {});
    const liveSpy = vi
      .spyOn(host.client, "live")
      .mockReturnValueOnce(lateLive.promise)
      .mockImplementation(neverSettles);

    let switching!: Promise<void>;
    act(() => {
      switching = host.controller().choose("second");
    });

    // Reject late at t = 7,900ms: must share the original 8,000ms deadline, NOT extend to 15,900ms.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_900);
      lateLive.reject(new ApiError(503, "late_503"));
      await switching;
    });
    expect(host.controller().online).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(host.controller().online).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText(host.bannerText())).toBeVisible();

    // Also verify hanging physical IPC probe is not piled up with a second concurrent probe.
    cleanup();
    vi.useRealTimers();
    const hostCap = await mountDesktopConversation();
    await hostCap.openFirstOnline();
    vi.useFakeTimers();

    const capLiveSpy = vi
      .spyOn(hostCap.client, "live")
      .mockRejectedValueOnce(new ApiError(503, "initial_503"))
      .mockImplementation(neverSettles);

    await act(async () => {
      await hostCap.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(8_100);
    });
    expect(hostCap.controller().online).toBe(false);
    // 1 initial refresh + at most 1 unsettled physical probe (no second leaked IPC piled on top).
    expect(capLiveSpy).toHaveBeenCalledTimes(2);
    expect(liveSpy).toHaveBeenCalledTimes(1);
  });

  it("preserves another session's healthy parked warm stream after session-level degradation while requiring fresh host proof", async () => {
    // Subcase A: B degrades via 503s while host & A's parked stream remain healthy -> returning to A
    // keeps A's parked stream open (no close, no cold /live read) and confirms online via fresh /access.
    const hostHealthy = await mountDesktopConversation();
    await hostHealthy.openFirstOnline();

    await act(async () => {
      await hostHealthy.controller().choose("second");
    });
    hostHealthy.emit(0, "snapshot", { live: live("second") }, "second");
    hostHealthy.ready(0, "second");
    vi.useFakeTimers();

    const liveSpy = vi
      .spyOn(hostHealthy.client, "live")
      .mockRejectedValue(new ApiError(503, "session_b_503"));
    await act(async () => {
      await hostHealthy.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(hostHealthy.controller().online).toBe(false);

    liveSpy.mockClear();
    hostHealthy.closeStream.mockClear();
    await act(async () => {
      await hostHealthy.controller().choose("first");
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(hostHealthy.controller().selected).toBe("first");
    expect(hostHealthy.closeStream).not.toHaveBeenCalledWith("first");
    expect(liveSpy).not.toHaveBeenCalled();
    expect(hostHealthy.controller().live?.sessionId).toBe("first");
    expect(hostHealthy.controller().online).toBe(true);
    expect(screen.queryByText(hostHealthy.bannerText())).toBeNull();

    cleanup();
    vi.useRealTimers();

    // Subcase B: B degrades via 503s AND host is actually dead -> returning to parked A must NOT
    // trust A's synthetic local session-ready to flip online=true when fresh /access fails/hangs.
    const hostDead = await mountDesktopConversation();
    await hostDead.openFirstOnline();

    await act(async () => {
      await hostDead.controller().choose("second");
    });
    hostDead.emit(0, "snapshot", { live: live("second") }, "second");
    hostDead.ready(0, "second");
    vi.useFakeTimers();

    vi.spyOn(hostDead.client, "live").mockRejectedValue(new ApiError(503, "session_b_503"));
    await act(async () => {
      await hostDead.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(hostDead.controller().online).toBe(false);

    vi.spyOn(hostDead.client, "access").mockImplementation(() => new Promise<never>(() => {}));
    await act(async () => {
      await hostDead.controller().choose("first");
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hostDead.controller().selected).toBe("first");
    expect(hostDead.controller().online).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText(hostDead.bannerText())).toBeVisible();
  });

  it("rejects stale warm projection when warm verification /access reveals a new bootId or permission downgrade", async () => {
    // Subcase A: new bootId + send:false -> must clear old selection/stream and publish new access.
    const hostBoot = await mountDesktopConversation();
    await hostBoot.openFirstOnline();
    await act(async () => {
      await hostBoot.controller().choose("second");
    });
    hostBoot.emit(0, "snapshot", { live: live("second") }, "second");
    hostBoot.ready(0, "second");
    vi.useFakeTimers();

    vi.spyOn(hostBoot.client, "live").mockRejectedValue(new ApiError(503, "session_b_503"));
    await act(async () => {
      await hostBoot.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(hostBoot.controller().online).toBe(false);

    vi.spyOn(hostBoot.client, "access").mockResolvedValueOnce({
      status: "approved",
      protocolVersion: 2,
      csrfToken: "new-csrf",
      bootId: "boot-2",
      experimentalEnabled: true,
      device: { id: "test", name: "Test", send: false, approve: true, manage: true },
    });
    hostBoot.closeStream.mockClear();

    await act(async () => {
      await hostBoot.controller().choose("first");
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(hostBoot.closeStream).toHaveBeenCalledWith("first");
    expect(hostBoot.controller().access?.bootId).toBe("boot-2");
    expect(hostBoot.controller().access?.device?.send).toBe(false);
    expect(hostBoot.controller().selected).toBe("");
    expect(hostBoot.controller().controlReady).toBe(false);
    expect(hostBoot.controller().online).toBe(false);

    cleanup();
    vi.useRealTimers();

    // Subcase B: same bootId, send downgraded true -> false -> must publish send:false and block canSend.
    const hostPerm = await mountDesktopConversation();
    await hostPerm.openFirstOnline();
    await act(async () => {
      await hostPerm.controller().choose("second");
    });
    hostPerm.emit(0, "snapshot", { live: live("second") }, "second");
    hostPerm.ready(0, "second");
    vi.useFakeTimers();

    const livePerm = vi
      .spyOn(hostPerm.client, "live")
      .mockRejectedValue(new ApiError(503, "session_b_503"));
    await act(async () => {
      await hostPerm.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(hostPerm.controller().online).toBe(false);

    livePerm.mockRestore();
    vi.spyOn(hostPerm.client, "access").mockResolvedValue({
      status: "approved",
      protocolVersion: 2,
      csrfToken: "same-boot-csrf",
      bootId: "boot",
      experimentalEnabled: true,
      device: { id: "test", name: "Test", send: false, approve: true, manage: true },
    });

    await act(async () => {
      await hostPerm.controller().choose("first");
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(hostPerm.controller().access?.device?.send).toBe(false);
    expect(hostPerm.controller().canSend).toBe(false);
  });

  it("allows real live wire snapshots and session-ready to recover online while warm /access hangs", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    await act(async () => {
      await host.controller().choose("second");
    });
    host.emit(0, "snapshot", { live: live("second") }, "second");
    host.ready(0, "second");
    vi.useFakeTimers();

    vi.spyOn(host.client, "live").mockRejectedValue(new ApiError(503, "session_b_503"));
    await act(async () => {
      await host.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(host.controller().online).toBe(false);

    // Warm /access hangs, so synthetic parked replay must NOT flip online=true yet.
    vi.spyOn(host.client, "access").mockImplementation(() => new Promise<never>(() => {}));
    await act(async () => {
      await host.controller().choose("first");
    });
    expect(host.controller().selected).toBe("first");
    expect(host.controller().online).toBe(false);

    // At 500ms, a REAL live snapshot + session-ready arrive over A's active stream -> MUST recover immediately.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    host.emit(1, "snapshot", { live: live("first", 2) }, "first");
    host.ready(1, "first");

    expect(host.controller().live?.revision).toBe(2);
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Advancing past 3.5s timeout and 23.5s stays online with zero banner.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(23_500);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("preserves the 8s hard deadline across busy handoff, wall-clock rollback, and Promise.all history-busy boundaries", async () => {
    // Subcase A: cold switch /live returns operation_busy, automatic refresh /live hangs silently -> 8s offline.
    const hostHang = await mountDesktopConversation();
    await hostHang.openFirstOnline();
    vi.useFakeTimers();

    vi.spyOn(hostHang.client, "live")
      .mockRejectedValueOnce(new ApiError(409, "operation_busy"))
      .mockImplementation(() => new Promise<never>(() => {}));

    await act(async () => {
      await hostHang.controller().choose("second");
    });
    expect(hostHang.controller().online).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_900);
    });
    expect(hostHang.controller().online).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(hostHang.controller().online).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText(hostHang.bannerText())).toBeVisible();

    cleanup();
    vi.useRealTimers();

    // Subcase B: cold switch /live returns operation_busy, automatic refresh fails late at 7.9s -> 8s offline (not 15.9s).
    const hostLate = await mountDesktopConversation();
    await hostLate.openFirstOnline();
    vi.useFakeTimers();

    const lateRefreshLive = deferred<Live>();
    vi.spyOn(hostLate.client, "live")
      .mockRejectedValueOnce(new ApiError(409, "operation_busy"))
      .mockReturnValueOnce(lateRefreshLive.promise)
      .mockImplementation(() => new Promise<never>(() => {}));

    await act(async () => {
      await hostLate.controller().choose("second");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_900);
      lateRefreshLive.reject(new ApiError(503, "late_after_busy"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hostLate.controller().online).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(hostLate.controller().online).toBe(false);

    cleanup();
    vi.useRealTimers();

    // Subcase C: wall-clock jumps backward 60s before late failure at 7.9s -> still degrades at elapsed 8s (not 68s).
    const hostClock = await mountDesktopConversation();
    await hostClock.openFirstOnline();
    vi.useFakeTimers();

    const clockLive = deferred<Live>();
    vi.spyOn(hostClock.client, "live")
      .mockReturnValueOnce(clockLive.promise)
      .mockImplementation(() => new Promise<never>(() => {}));

    let choosingClock!: Promise<void>;
    act(() => {
      choosingClock = hostClock.controller().choose("second");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_900);
      vi.setSystemTime(Date.now() - 60_000);
      clockLive.reject(new ApiError(503, "after_wall_clock_rollback"));
      await choosingClock;
    });
    expect(hostClock.controller().online).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(hostClock.controller().online).toBe(false);

    cleanup();
    vi.useRealTimers();

    // Subcase D: Promise.all boundary - history returns operation_busy immediately while sibling /live hangs,
    // and follow-up refresh also returns operation_busy -> pure busy stays online & fenced past 12s.
    const hostSib = await mountDesktopConversation();
    await hostSib.openFirstOnline();
    vi.useFakeTimers();

    vi.spyOn(hostSib.client, "events").mockRejectedValue(new ApiError(409, "operation_busy"));
    vi.spyOn(hostSib.client, "live")
      .mockImplementationOnce(() => new Promise<never>(() => {}))
      .mockRejectedValue(new ApiError(409, "operation_busy"));

    act(() => {
      void hostSib.controller().choose("second");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(hostSib.controller().selected).toBe("second");
    expect(hostSib.controller().online).toBe(true);
    expect(hostSib.controller().controlReady).toBe(false);
    expect(screen.queryByText(hostSib.bannerText())).toBeNull();
  });

  it("caps unsettled physical warm /access IPC requests across repeated warm revisits", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    await act(async () => {
      await host.controller().choose("second");
    });
    host.emit(0, "snapshot", { live: live("second") }, "second");
    host.ready(0, "second");
    vi.useFakeTimers();

    const liveSpy = vi
      .spyOn(host.client, "live")
      .mockRejectedValue(new ApiError(503, "session_b_503"));
    await act(async () => {
      await host.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(host.controller().online).toBe(false);

    const accessSpy = vi
      .spyOn(host.client, "access")
      .mockImplementationOnce(() => new Promise<never>(() => {}));

    // Revisit 1 (warm "first"): fires 1 hanging physical /access IPC, times out logically at 3.5s.
    await act(async () => {
      await host.controller().choose("first");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_600);
    });
    expect(host.controller().online).toBe(false);
    expect(accessSpy).toHaveBeenCalledTimes(1);

    // Recover "first" via live wire event so switching back to "second" re-parks "first" warm while
    // physical /access IPC #1 is STILL unsettled.
    host.emit(1, "snapshot", { live: live("first", 2) }, "first");
    host.ready(1, "first");
    expect(host.controller().online).toBe(true);
    expect(host.controller().controlReady).toBe(true);

    // Switch to "second" (re-parking "first"), degrade "second" via 3 spaced 503 waves, then revisit warm "first".
    liveSpy.mockResolvedValueOnce(live("second", 2));
    await act(async () => {
      await host.controller().choose("second");
    });
    host.emit(1, "snapshot", { live: live("second", 2) }, "second");
    host.ready(1, "second");
    expect(host.controller().online).toBe(true);

    liveSpy.mockRejectedValue(new ApiError(503, "session_b_503_round2"));
    for (let wave = 0; wave < 3; wave++) {
      await act(async () => {
        if (wave > 0) await vi.advanceTimersByTimeAsync(600);
        await host.controller().refresh(false);
      });
    }
    expect(host.controller().online).toBe(false);

    // Revisit 2 (warm "first" is parked again!): unsettled physical IPC #1 MUST block a 2nd leaked /access IPC.
    accessSpy.mockClear();
    accessSpy.mockImplementation(() => new Promise<never>(() => {}));
    await act(async () => {
      await host.controller().choose("first");
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_600);
    });
    expect(host.controller().online).toBe(false);
    expect(accessSpy).not.toHaveBeenCalled();
  });

  it("keeps a healthy idle connection online after a single transient 503 via bounded confirmation probe", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    // Inject ONE transient 503 and then perform NO user actions, NO refreshes, and NO SSE events.
    vi.spyOn(host.client, "live").mockRejectedValueOnce(new ApiError(503, "single_transient_503"));

    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Even with complete idle silence past the 8s degradation window and 2s banner debounce,
    // the bounded active confirmation probe verifies host liveness and cancels degradation.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("isolates degradation timers and wave counts across cold session switches", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    // Session A hits a transient failure at t = 0 and subsequent probes hang silently so
    // session A's 8s degradation timer remains armed right up to t = 7,900ms.
    const neverSettles = () => new Promise<never>(() => {});
    const liveSpy = vi
      .spyOn(host.client, "live")
      .mockRejectedValueOnce(new ApiError(503, "session_a_transient"))
      .mockImplementation(neverSettles);

    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);

    // Advance to 7,900ms (100ms before session A's 8s window expires).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_900);
    });
    expect(host.controller().online).toBe(true);

    // Cold-switch to healthy session B whose read takes 3,000ms.
    const slowEventsB = deferred<ConversationEventPage>();
    const slowLiveB = deferred<Live>();
    vi.spyOn(host.client, "events").mockReturnValueOnce(slowEventsB.promise);
    liveSpy.mockReset();
    liveSpy.mockReturnValueOnce(slowLiveB.promise);

    let switching!: Promise<void>;
    act(() => {
      switching = host.controller().choose("second");
    });

    // Crossing session A's old 8,000ms mark (+100ms) and waiting 3,000ms for healthy B must
    // NEVER degrade session B or flash the banner.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(host.controller().selected).toBe("second");
    expect(host.controller().online).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_900);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    await act(async () => {
      slowEventsB.resolve(page("second history"));
      slowLiveB.resolve(live("second", 2));
      await switching;
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Also verify session A's failure waves never stack into session B: after 2 waves on A,
    // switching to B and seeing 1 transient failure on B starts fresh at wave 1 (stays online).
    liveSpy
      .mockRejectedValueOnce(new ApiError(503, "second_wave_1"))
      .mockRejectedValueOnce(new ApiError(503, "second_wave_2"));
    await act(async () => {
      await host.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(600);
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);

    liveSpy.mockRejectedValueOnce(new ApiError(503, "first_fresh_wave_1"));
    await act(async () => {
      await host.controller().choose("first");
    });
    expect(host.controller().selected).toBe("first");
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("degrades online after sustained blackhole unreachability past the window, shows the banner, and recovers immediately", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    // First read fails immediately, then backend silently blackholes subsequent probe requests.
    const liveSpy = vi
      .spyOn(host.client, "live")
      .mockRejectedValueOnce(new ApiError(503, "backend_unreachable"))
      .mockImplementation(() => new Promise<never>(() => {}));

    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Still inside the sustained window -> stays online.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7_500);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Crossing the 8s window without any successful read degrades online to false.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(host.controller().online).toBe(false);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Existing 2s SessionReader debounce surfaces the connection-lost banner.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText(host.bannerText())).toBeVisible();

    // Backend recovers -> single successful read flips online back to true immediately.
    liveSpy.mockRestore();
    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("degrades online when three distinct spaced failure waves occur without intervening recovery", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    const liveSpy = vi
      .spyOn(host.client, "live")
      .mockRejectedValue(new ApiError(503, "sustained_503"));

    // Wave 1 (t = 0)
    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);

    // Wave 2 (t = 600ms)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);

    // Wave 3 (t = 1200ms) -> threshold reached
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(false);

    // Banner appears after 2s debounce.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText(host.bannerText())).toBeVisible();

    // Recovery immediately clears offline state and banner.
    liveSpy.mockRestore();
    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("keeps online true with zero banner flash during a slow 3s onCold warm-stream revalidation", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();

    // Switch to second session so "first" is parked in warmStreams.
    await act(async () => {
      await host.controller().choose("second");
    });
    host.emit(0, "snapshot", { live: live("second") }, "second");
    host.ready(0, "second");
    expect(host.controller().online).toBe(true);

    vi.useFakeTimers();

    const slowEvents = deferred<ConversationEventPage>();
    const slowLive = deferred<Live>();
    vi.spyOn(host.client, "events").mockReturnValueOnce(slowEvents.promise);
    vi.spyOn(host.client, "live").mockReturnValueOnce(slowLive.promise);

    // Return to "first" while parked stream is still warm at peek(), then evict the parked
    // stream before useSessionLive's passive effect claims it so warmReturn.onCold() triggers.
    const parkedFirst = host.streams.get("first")!;
    expect(parkedFirst).toBeDefined();
    act(() => {
      void host.controller().choose("first");
      parkedFirst.event("unavailable", "{}");
    });

    // onCold clears stale live projection, but must NOT preemptively flip online to false.
    expect(host.controller().selected).toBe("first");
    expect(host.controller().live).toBeUndefined();
    expect(host.controller().online).toBe(true);
    expect(host.controller().controlReady).toBe(false);

    // Simulate a healthy 3s slow re-read (exceeds the 2s banner debounce).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Complete the slow re-read and confirm normal settled state.
    await act(async () => {
      slowEvents.resolve(page("first revalidated history"));
      slowLive.resolve(live("first", 2));
      await Promise.resolve();
    });
    expect(host.controller().online).toBe(true);
    expect(host.controller().live?.revision).toBe(2);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("never lets a parked warm revisit resurrect confirmed offline state when revalidation hangs silently", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();

    // Park session A by switching to session B.
    await act(async () => {
      await host.controller().choose("second");
    });
    host.emit(0, "snapshot", { live: live("second") }, "second");
    host.ready(0, "second");
    expect(host.controller().online).toBe(true);

    vi.useFakeTimers();

    // Session B explicitly disconnects -> confirmed offline.
    host.disconnect("second");
    expect(host.controller().online).toBe(false);

    // Returning to parked session A while offline must NOT let warmStreams.peek() resurrect
    // online=true even when A's parked stream is evicted right before claim and reads hang.
    vi.spyOn(host.client, "events").mockImplementationOnce(() => new Promise<never>(() => {}));
    vi.spyOn(host.client, "live").mockImplementationOnce(() => new Promise<never>(() => {}));
    const parkedFirst = host.streams.get("first");
    act(() => {
      void host.controller().choose("first");
      parkedFirst?.event("unavailable", "{}");
    });

    expect(host.controller().selected).toBe("first");
    expect(host.controller().online).toBe(false);

    // Existing 2s debounce surfaces the banner instead of staying falsely online for 60s.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText(host.bannerText())).toBeVisible();
  });

  it("degrades to offline and shows the banner when an online onCold revalidation hangs silently past the deadline", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();

    await act(async () => {
      await host.controller().choose("second");
    });
    host.emit(0, "snapshot", { live: live("second") }, "second");
    host.ready(0, "second");
    expect(host.controller().online).toBe(true);

    vi.useFakeTimers();

    // Trigger onCold while previously online, then hang both events/live and the fresh stream.
    vi.spyOn(host.client, "events").mockImplementationOnce(() => new Promise<never>(() => {}));
    vi.spyOn(host.client, "live").mockImplementationOnce(() => new Promise<never>(() => {}));
    const parkedFirst = host.streams.get("first")!;
    act(() => {
      void host.controller().choose("first");
      parkedFirst.event("unavailable", "{}");
    });

    expect(host.controller().selected).toBe("first");
    expect(host.controller().live).toBeUndefined();
    expect(host.controller().online).toBe(true);

    // Still online during healthy slow window (3s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Past the 8s revalidation deadline with zero response from either read or stream -> offline.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100);
    });
    expect(host.controller().online).toBe(false);

    // 2s debounce -> banner visible (never stuck fake-online for 60s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText(host.bannerText())).toBeVisible();
  });

  it("keeps online true with zero banner flash during a slow 3s cold session switch after already being online", async () => {
    const host = await mountDesktopConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    const slowEvents = deferred<ConversationEventPage>();
    const slowLive = deferred<Live>();
    vi.spyOn(host.client, "events").mockReturnValueOnce(slowEvents.promise);
    vi.spyOn(host.client, "live").mockReturnValueOnce(slowLive.promise);

    let choosing!: Promise<void>;
    act(() => {
      choosing = host.controller().choose("second");
    });

    expect(host.controller().selected).toBe("second");
    expect(host.controller().online).toBe(true);
    expect(host.controller().controlReady).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    await act(async () => {
      slowEvents.resolve(page("second slow history"));
      slowLive.resolve(live("second", 2));
      await choosing;
    });
    expect(host.controller().online).toBe(true);
    expect(host.controller().live?.sessionId).toBe("second");
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("preserves access_ended full reset, operation_busy refreshRequired-only, protocol mismatch, and AbortError semantics verbatim", async () => {
    // 1. operation_busy: stays online, no error, no degradation timer, fences controlReady
    const busyHost = await mountDesktopConversation();
    await busyHost.openFirstOnline();
    vi.useFakeTimers();

    vi.spyOn(busyHost.client, "live").mockRejectedValueOnce(new ApiError(409, "operation_busy"));
    await act(async () => {
      await busyHost.controller().refresh(false);
    });
    expect(busyHost.controller().online).toBe(true);
    expect(busyHost.controller().error).toBe(false);
    expect(busyHost.controller().controlReady).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(busyHost.controller().online).toBe(true);
    expect(screen.queryByText(busyHost.bannerText())).toBeNull();

    // 2. AbortError: ignored without touching online or arming degradation
    vi.spyOn(busyHost.client, "live").mockRejectedValueOnce(
      new DOMException("aborted", "AbortError"),
    );
    await act(async () => {
      await busyHost.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(busyHost.controller().online).toBe(true);

    // 3. Protocol mismatch: immediately flags unsupported protocol and flips offline
    vi.spyOn(busyHost.client, "live").mockRejectedValueOnce(
      new ApiError(426, "incompatible_protocol"),
    );
    await act(async () => {
      await busyHost.controller().refresh(false);
    });
    expect(busyHost.controller()["incompatible"]).toBe(true);
    expect(busyHost.controller().online).toBe(false);

    cleanup();
    vi.useRealTimers();

    // 4. access_ended: immediate full reset + ended access
    const endedHost = await mountDesktopConversation();
    await endedHost.openFirstOnline();
    vi.spyOn(endedHost.client, "access").mockRejectedValueOnce(new ApiError(401, "access_ended"));
    await act(async () => {
      await endedHost.controller().refresh(false);
    });
    expect(endedHost.controller().access?.status).toBe("ended");
    expect(endedHost.controller().online).toBe(false);
    expect(endedHost.controller().selected).toBe("");
    expect(endedHost.controller().sessions).toEqual([]);
  });
});

describe("online degradation state machine and single-fail mutation guard", () => {
  function runTransientBlipWithRecovery(failureThreshold?: number) {
    let online = true;
    const tracker = createOnlineDegradationTracker({
      ...(failureThreshold !== undefined ? { failureThreshold } : {}),
      onDegrade: () => {
        online = false;
      },
    });
    const first = tracker.recordFailure(1_000);
    if (first.degraded) online = false;
    const onlineAfterSingleFailure = online;
    // Retry succeeds 500ms later and resets pending evidence.
    tracker.reset();
    vi.advanceTimersByTime(ONLINE_DEGRADATION_WINDOW_MS + 1_000);
    return {
      degradedOnSingleFailure: first.degraded,
      onlineAfterSingleFailure,
      onlineAfterRecoveryAndWindow: online,
      pendingAfterReset: tracker.isPending(),
    };
  }

  it("enforces coalescing, sustained window, failure threshold, and instant reset invariants", () => {
    vi.useFakeTimers();
    const onDegrade = vi.fn();
    const tracker = createOnlineDegradationTracker({ onDegrade });

    // First failure arms window without degrading.
    expect(tracker.recordFailure(10_000)).toEqual({
      degraded: false,
      consecutiveFailures: 1,
      firstFailedAt: 10_000,
    });
    expect(tracker.isPending()).toBe(true);

    // Failures inside the coalesce window count as the same failure wave.
    expect(tracker.recordFailure(10_009)).toEqual({
      degraded: false,
      consecutiveFailures: 1,
      firstFailedAt: 10_000,
    });
    expect(tracker.recordFailure(10_000 + ONLINE_FAILURE_COALESCE_MS - 1)).toEqual({
      degraded: false,
      consecutiveFailures: 1,
      firstFailedAt: 10_000,
    });

    // Resetting on a healthy read cancels the armed degradation timer.
    tracker.reset();
    expect(tracker.isPending()).toBe(false);
    vi.advanceTimersByTime(ONLINE_DEGRADATION_WINDOW_MS * 2);
    expect(onDegrade).not.toHaveBeenCalled();

    // Reaching ONLINE_DEGRADATION_FAILURE_THRESHOLD distinct waves degrades immediately.
    let degraded = false;
    for (let wave = 0; wave < ONLINE_DEGRADATION_FAILURE_THRESHOLD; wave++) {
      const outcome = tracker.recordFailure(20_000 + wave * ONLINE_FAILURE_COALESCE_MS);
      degraded = outcome.degraded;
      if (wave < ONLINE_DEGRADATION_FAILURE_THRESHOLD - 1) expect(degraded).toBe(false);
    }
    expect(degraded).toBe(true);
    expect(tracker.isPending()).toBe(false);
    // Timer was cancelled on threshold degradation so onDegrade does not double-fire.
    vi.advanceTimersByTime(ONLINE_DEGRADATION_WINDOW_MS * 2);
    expect(onDegrade).not.toHaveBeenCalled();

    // Time-window expiry without recovery triggers onDegrade once.
    tracker.recordFailure(30_000);
    vi.advanceTimersByTime(ONLINE_DEGRADATION_WINDOW_MS - 1);
    expect(onDegrade).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onDegrade).toHaveBeenCalledTimes(1);
    expect(tracker.isPending()).toBe(false);
  });

  it("mutation guard: default sustained policy passes while mutated single-fail policy is caught", () => {
    vi.useFakeTimers();

    const productionPolicy = runTransientBlipWithRecovery();
    expect(productionPolicy).toEqual({
      degradedOnSingleFailure: false,
      onlineAfterSingleFailure: true,
      onlineAfterRecoveryAndWindow: true,
      pendingAfterReset: false,
    });

    // Mutating back to single-fail immediate offline (failureThreshold: 1) violates the invariant.
    const singleFailMutant = runTransientBlipWithRecovery(1);
    expect(singleFailMutant.degradedOnSingleFailure).toBe(true);
    expect(singleFailMutant.onlineAfterSingleFailure).toBe(false);
  });

  it("P2-1: stale active or warm probe /access never overwrites newer same-generation access accepted via notification, deduplicates in-flight refresh, and ignores switched selection", async () => {
    const approvedAccess = (send: boolean, bootId = "boot"): Access => ({
      status: "approved",
      protocolVersion: 2,
      csrfToken: send ? "csrf-send" : "csrf-readonly",
      bootId,
      experimentalEnabled: true,
      device: { id: "test", name: "Test", send, approve: true, manage: true },
    });

    // Subcase A: active probe /access hangs -> catalog access-changed accepts send:false -> stale probe delivers send:true
    // while any follow-up normal /access hangs -> controller MUST stay send:false (never revert to send:true!).
    const hostActive = await mountDesktopConversation();
    await hostActive.openFirstOnline();
    vi.useFakeTimers();

    const activeProbeAccess = deferred<Access>();
    let probeCallsA = 0;
    let notificationAccessDelivered = false;
    const accessSpyA = vi
      .spyOn(hostActive.client, "access")
      .mockImplementation((_signal, options) => {
        if (options) {
          probeCallsA += 1;
          return probeCallsA === 1 ? activeProbeAccess.promise : new Promise<never>(() => {});
        }
        if (!notificationAccessDelivered) return Promise.resolve(approvedAccess(true));
        return new Promise<never>(() => {});
      });
    vi.spyOn(hostActive.client, "live")
      .mockRejectedValueOnce(new ApiError(503, "transient_active_probe_trigger"))
      .mockImplementation(() => new Promise<never>(() => {}));

    await act(async () => {
      await hostActive.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(accessSpyA).toHaveBeenCalledTimes(2); // initial refresh + isolated active probe

    // Catalog stream delivers access-changed -> normal syncAccess accepts send:false, then subsequent normal reads hang.
    accessSpyA.mockImplementation((_signal, options) => {
      if (options) {
        probeCallsA += 1;
        return probeCallsA === 1 ? activeProbeAccess.promise : new Promise<never>(() => {});
      }
      if (!notificationAccessDelivered) {
        notificationAccessDelivered = true;
        return Promise.resolve(approvedAccess(false));
      }
      return new Promise<never>(() => {});
    });
    await act(async () => {
      hostActive.streams.get("")!.event("access-changed", "{}");
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hostActive.controller().access?.device?.send).toBe(false);

    // Now the earlier hanging active probe returns stale send:true -> MUST NOT revert send:false!
    await act(async () => {
      activeProbeAccess.resolve(approvedAccess(true));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(hostActive.controller().access?.device?.send).toBe(false);

    cleanup();
    vi.useRealTimers();

    // Subcase B: warm probe /access hangs -> catalog access-changed accepts send:false -> stale warm probe delivers send:true.
    const hostWarm = await mountDesktopConversation();
    await hostWarm.openFirstOnline();
    await act(async () => {
      await hostWarm.controller().choose("second");
    });
    hostWarm.emit(0, "snapshot", { live: live("second") }, "second");
    hostWarm.ready(0, "second");
    vi.useFakeTimers();

    vi.spyOn(hostWarm.client, "live").mockRejectedValue(new ApiError(503, "degrade_b"));
    await act(async () => {
      await hostWarm.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(2_500);
    });
    expect(hostWarm.controller().online).toBe(false);

    const warmProbeAccess = deferred<Access>();
    let warmNotifDelivered = false;
    vi.spyOn(hostWarm.client, "access").mockImplementation((_signal, options) => {
      if (options) return warmProbeAccess.promise;
      if (!warmNotifDelivered) {
        warmNotifDelivered = true;
        return Promise.resolve(approvedAccess(false));
      }
      return new Promise<never>(() => {});
    });

    await act(async () => {
      await hostWarm.controller().choose("first");
    });
    expect(hostWarm.controller().selected).toBe("first");

    // Notification updates canonical access to send:false while warm probe is still hanging.
    await act(async () => {
      hostWarm.streams.get("")!.event("access-changed", "{}");
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hostWarm.controller().access?.device?.send).toBe(false);

    // Late stale warm probe delivers send:true -> MUST NOT revert send:false or open controls!
    await act(async () => {
      warmProbeAccess.resolve(approvedAccess(true));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(hostWarm.controller().access?.device?.send).toBe(false);
    expect(hostWarm.controller().controlReady).toBe(false);

    cleanup();
    vi.useRealTimers();

    // Subcase C: normal refresh in-flight with hanging /access -> probe delivers downgrade send:false first ->
    // single /catalog and single /live run, and late normal /access (send:true) neither rolls back nor duplicates reads.
    const hostInflight = await mountDesktopConversation();
    await hostInflight.openFirstOnline();
    vi.useFakeTimers();

    const normalAccessFlight = deferred<Access>();
    const probeAccessFlight = deferred<Access>();
    vi.spyOn(hostInflight.client, "live")
      .mockRejectedValueOnce(new ApiError(503, "arm_probe"))
      .mockResolvedValue(live("first", 2));
    await act(async () => {
      await hostInflight.controller().refresh(false);
    });

    vi.spyOn(hostInflight.client, "access").mockImplementation((_signal, options) => {
      if (options) return probeAccessFlight.promise;
      return normalAccessFlight.promise;
    });
    const catalogSpy = vi.spyOn(hostInflight.client, "catalog");
    const liveSpyC = vi.spyOn(hostInflight.client, "live").mockResolvedValue(live("first", 3));
    catalogSpy.mockClear();
    liveSpyC.mockClear();

    // Start normal refresh at t=500ms (hangs on normalAccessFlight); probe starts at t=1,000ms.
    let inflightRefresh!: Promise<void>;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      inflightRefresh = hostInflight.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(500);
    });

    // Probe delivers send:false first; then hung normalAccessFlight resolves with old send:true.
    await act(async () => {
      probeAccessFlight.resolve(approvedAccess(false));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      normalAccessFlight.resolve(approvedAccess(true));
      await inflightRefresh;
      await Promise.resolve();
      await Promise.resolve();
    });

    const retainedDraft = "Keep this draft on the device after send access is revoked";
    act(() => hostInflight.controller().setMessage(retainedDraft));
    const requests = vi.spyOn(hostInflight.client, "request");
    await act(async () => hostInflight.controller().control("send"));
    expect({
      sends: requests.mock.calls.filter(([path]) => path === "send").length,
      message: hostInflight.controller().message,
    }).toEqual({ sends: 0, message: retainedDraft });
    expect(hostInflight.controller().access?.device?.send).toBe(false);
    expect(hostInflight.controller().controlReady).toBe(false);
    expect(catalogSpy).toHaveBeenCalledTimes(1);
    expect(liveSpyC).toHaveBeenCalledTimes(1);

    cleanup();
    vi.useRealTimers();

    // Subcase D: selection switched before hanging probe returns -> probe scope change is ignored for dead selection.
    const hostSwitch = await mountDesktopConversation();
    await hostSwitch.openFirstOnline();
    vi.useFakeTimers();

    const switchedProbe = deferred<Access>();
    vi.spyOn(hostSwitch.client, "live")
      .mockRejectedValueOnce(new ApiError(503, "arm_switch_probe"))
      .mockResolvedValue(live("second", 1));
    await act(async () => {
      await hostSwitch.controller().refresh(false);
    });
    vi.spyOn(hostSwitch.client, "access").mockImplementation((_signal, options) => {
      if (options) return switchedProbe.promise;
      return Promise.resolve(approvedAccess(true));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    await act(async () => {
      await hostSwitch.controller().choose("second");
    });
    await act(async () => {
      switchedProbe.resolve(approvedAccess(false, "boot-2"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hostSwitch.controller().selected).toBe("second");
    expect(hostSwitch.controller().access?.bootId).toBe("boot");
    expect(hostSwitch.controller().access?.device?.send).toBe(true);
  });

  it("P2-2: older-protocol host without protocolVersion degrades on sustained /live 503 instead of resetting every second", async () => {
    const host = await mountDesktopConversation(["first", "second"], {
      protocolVersion: undefined,
    });
    await act(async () => {
      await host.controller().choose("first");
    });
    expect(host.controller().online).toBe(true);
    vi.useFakeTimers();

    const catalogSpy = vi.spyOn(host.client, "catalog");
    const liveSpy = vi
      .spyOn(host.client, "live")
      .mockRejectedValue(new ApiError(503, "old_protocol_live_503"));
    catalogSpy.mockClear();
    liveSpy.mockClear();

    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);

    // Sustained fast-fail /live 503 with healthy unchanged old-protocol /access MUST degrade in 2s and show banner at 4s.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_200);
    });
    expect(host.controller().online).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText(host.bannerText())).toBeVisible();

    // Advance out to 20s: must NOT loop 21 /live + 21 /catalog requests!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16_000);
    });
    expect(host.controller().online).toBe(false);
    expect(catalogSpy.mock.calls.length).toBeLessThanOrEqual(2);
    expect(liveSpy.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it("P2-3: opening read shares one-shot busy handling across both completion orders without re-locking recovered controls", async () => {
    // Order A: history returns 409 first, sibling /live returns 409 late after automatic refresh + stream ready recovered controls.
    const hostHistFirst = await mountDesktopConversation();
    await hostHistFirst.openFirstOnline();
    vi.useFakeTimers();

    const slowOpeningLive = deferred<Live>();
    const liveSpyA = vi
      .spyOn(hostHistFirst.client, "live")
      .mockReturnValueOnce(slowOpeningLive.promise)
      .mockResolvedValueOnce(live("second", 2))
      .mockImplementation(() => new Promise<never>(() => {}));
    vi.spyOn(hostHistFirst.client, "events")
      .mockRejectedValueOnce(new ApiError(409, "operation_busy"))
      .mockResolvedValue(page("second history"));

    act(() => {
      void hostHistFirst.controller().choose("second");
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    hostHistFirst.emit(0, "snapshot", { live: live("second", 2) }, "second");
    hostHistFirst.ready(0, "second");
    expect(hostHistFirst.controller().controlReady).toBe(true);
    const liveCallsBeforeLateBusyA = liveSpyA.mock.calls.length;

    // Late sibling /live from the same opening read now rejects with 409 operation_busy -> MUST NOT re-lock controls or start a 3rd /live!
    await act(async () => {
      slowOpeningLive.reject(new ApiError(409, "operation_busy"));
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(hostHistFirst.controller().controlReady).toBe(true);
    expect(liveSpyA.mock.calls.length).toBe(liveCallsBeforeLateBusyA);

    cleanup();
    vi.useRealTimers();

    // Order B: /live returns 409 first, sibling history returns 409 late after automatic refresh + stream ready recovered controls.
    const hostLiveFirst = await mountDesktopConversation();
    await hostLiveFirst.openFirstOnline();
    vi.useFakeTimers();

    const slowOpeningEvents = deferred<ConversationEventPage>();
    const liveSpyB = vi
      .spyOn(hostLiveFirst.client, "live")
      .mockRejectedValueOnce(new ApiError(409, "operation_busy"))
      .mockResolvedValueOnce(live("second", 2))
      .mockImplementation(() => new Promise<never>(() => {}));
    vi.spyOn(hostLiveFirst.client, "events")
      .mockReturnValueOnce(slowOpeningEvents.promise)
      .mockResolvedValue(page("second history"));

    await act(async () => {
      await hostLiveFirst.controller().choose("second");
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    hostLiveFirst.emit(0, "snapshot", { live: live("second", 2) }, "second");
    hostLiveFirst.ready(0, "second");
    expect(hostLiveFirst.controller().controlReady).toBe(true);
    const liveCallsBeforeLateBusyB = liveSpyB.mock.calls.length;

    // Late sibling events from the same opening read now rejects with 409 operation_busy -> MUST NOT re-lock controls or start a 3rd /live!
    await act(async () => {
      slowOpeningEvents.reject(new ApiError(409, "operation_busy"));
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(hostLiveFirst.controller().controlReady).toBe(true);
    expect(liveSpyB.mock.calls.length).toBe(liveCallsBeforeLateBusyB);

    cleanup();
    vi.useRealTimers();

    // Non-busy terminal error on sibling after busy is still handled normally (access_ended).
    const hostTerminal = await mountDesktopConversation();
    await hostTerminal.openFirstOnline();
    vi.useFakeTimers();
    const terminalLive = deferred<Live>();
    vi.spyOn(hostTerminal.client, "live")
      .mockReturnValueOnce(terminalLive.promise)
      .mockResolvedValue(live("second", 2));
    vi.spyOn(hostTerminal.client, "events")
      .mockRejectedValueOnce(new ApiError(409, "operation_busy"))
      .mockResolvedValue(page("second history"));

    act(() => {
      void hostTerminal.controller().choose("second");
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      terminalLive.reject(new ApiError(401, "access_ended"));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hostTerminal.controller().access?.status).toBe("ended");
  });

  it("P2-4: releasing a physical probe IPC slot wakes the waiting current-generation warm verification and respects switch cancellation", async () => {
    const host = await mountDesktopConversation(["first", "second", "third"]);
    await host.openFirstOnline();
    await act(async () => {
      await host.controller().choose("second");
    });
    host.emit(0, "snapshot", { live: live("second") }, "second");
    host.ready(0, "second");
    vi.useFakeTimers();

    // Degrade session B while its active probe /live IPC stays unsettled past the 8s window.
    const hangingActiveProbeLive = deferred<Live>();
    vi.spyOn(host.client, "live")
      .mockRejectedValueOnce(new ApiError(503, "b_initial_503"))
      .mockReturnValueOnce(hangingActiveProbeLive.promise)
      .mockResolvedValue(live("third", 1));

    await act(async () => {
      await host.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(1_000); // active probe starts & occupies physical slot (1/1)
      await vi.advanceTimersByTimeAsync(7_200); // 8s deadline degrades B offline while IPC is still unsettled
    });
    expect(host.controller().online).toBe(false);

    const accessSpy = vi.spyOn(host.client, "access");
    accessSpy.mockClear();

    // Warm revisit to A while B's physical IPC still holds the slot -> 0 /access sent yet, A stays offline & queued.
    await act(async () => {
      await host.controller().choose("first");
    });
    expect(host.controller().selected).toBe("first");
    expect(host.controller().online).toBe(false);
    expect(accessSpy).not.toHaveBeenCalled();

    // Now B's hanging physical probe IPC settles -> slot frees -> wakes waiting warm verification for A!
    await act(async () => {
      hangingActiveProbeLive.resolve(live("second", 2));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(accessSpy).toHaveBeenCalledTimes(1);
    expect(host.controller().online).toBe(true);
    expect(host.controller().controlReady).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    cleanup();
    vi.useRealTimers();

    // Switch cancellation fence: if user switches away from waiting warm A to cold C before slot frees,
    // releasing the slot MUST NOT trigger warm verification for dead selection A.
    const hostCancel = await mountDesktopConversation(["first", "second", "third"]);
    await hostCancel.openFirstOnline();
    await act(async () => {
      await hostCancel.controller().choose("second");
    });
    hostCancel.emit(0, "snapshot", { live: live("second") }, "second");
    hostCancel.ready(0, "second");
    vi.useFakeTimers();

    const hangingProbeCancel = deferred<Live>();
    const liveCancelSpy = vi
      .spyOn(hostCancel.client, "live")
      .mockRejectedValueOnce(new ApiError(503, "b_cancel_503"))
      .mockReturnValueOnce(hangingProbeCancel.promise)
      .mockImplementation(() => new Promise<never>(() => {}));

    await act(async () => {
      await hostCancel.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(8_200);
    });
    expect(hostCancel.controller().online).toBe(false);

    const accessCancelSpy = vi.spyOn(hostCancel.client, "access");
    accessCancelSpy.mockClear();

    await act(async () => {
      await hostCancel.controller().choose("first"); // queues waiter for A
    });
    expect(accessCancelSpy).not.toHaveBeenCalled();

    // Switch away to cold "third" before B's IPC settles -> cancels A's waiter!
    liveCancelSpy.mockImplementation(() => new Promise<never>(() => {}));
    act(() => {
      void hostCancel.controller().choose("third");
    });
    await act(async () => {
      hangingProbeCancel.resolve(live("second", 2));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(hostCancel.controller().selected).toBe("third");
    expect(accessCancelSpy).not.toHaveBeenCalled();
  });
});
