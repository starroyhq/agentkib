// @vitest-environment jsdom
import { useLayoutEffect } from "react";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  WebClient,
  type ConversationClientBridge,
  type ConversationEventPage,
  type Live,
  type SessionStreamHandlers,
} from "@agentkib/web-client";
import { SessionReader, webLayoutCopy } from "@agentkib/session-ui";
import { render } from "@/features/conversation/web-reader-test-utils";
import {
  useSessionController,
  type SessionController,
} from "@/features/conversation/web-session-controller";

beforeEach(() => sessionStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const page = (text: string, id = text): ConversationEventPage => ({
  events: [{ id, kind: "agent-message", content: text, attachment_count: 0, truncated: false }],
  warnings: [],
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

async function mountPairedWebConversation() {
  const streams = new Map<string, SessionStreamHandlers>();
  const closeStream = vi.fn<(id: string) => void>();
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
              device: { id: "paired-browser", send: true, approve: true, manage: true },
            }
          : operation === "catalog"
            ? {
                indexEnabled: true,
                sessions: ["first", "second"].map((sessionId) => ({
                  id: sessionId,
                  agent: "claude-code",
                  workspace_id: "workspace",
                  availability: "readable",
                  archived: false,
                  sidechain: false,
                })),
              }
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

  function Harness() {
    const controller = useSessionController({ client, embedded: true });
    useLayoutEffect(() => {
      currentRef.current = controller;
    });
    return (
      <SessionReader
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
  await waitFor(() => expect(controller().sessions).toHaveLength(2));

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
    expect(controller().streamReconnecting).toBe(false);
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
  };
}

describe("session online degradation and remote disconnect retention (paired web)", () => {
  it("preserves immediate offline detection and 2s banner on real paired-web stream disconnect", async () => {
    const host = await mountPairedWebConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    // Real remote SSE disconnect flips online=false immediately without waiting for the 8s window.
    host.disconnect("first");
    expect(host.controller().online).toBe(false);
    expect(host.controller().streamReconnecting).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    // Existing 2s debounce shows the connection-lost banner promptly.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(screen.getByText(host.bannerText())).toBeVisible();

    // Even if an independent HTTP refresh succeeds while the stream is still down, transport stays offline.
    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(false);
    expect(screen.getByText(host.bannerText())).toBeVisible();

    // Stream reconnect + session-ready restores online immediately and clears the banner.
    host.emit(1, "snapshot", { live: live("first", 2) }, "first");
    host.ready(1, "first");
    expect(host.controller().online).toBe(true);
    expect(host.controller().streamReconnecting).toBe(false);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });

  it("does not flash offline on a single transient paired-web HTTP read error while the stream stays healthy", async () => {
    const host = await mountPairedWebConversation();
    await host.openFirstOnline();
    vi.useFakeTimers();

    vi.spyOn(host.client, "access").mockRejectedValueOnce(new ApiError(503, "request_failed"));
    await act(async () => {
      await host.controller().refresh(false);
    });
    expect(host.controller().online).toBe(true);
    expect(host.controller().streamReconnecting).toBe(false);
    expect(screen.queryByText(host.bannerText())).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      await host.controller().refresh(false);
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(host.controller().online).toBe(true);
    expect(screen.queryByText(host.bannerText())).toBeNull();
  });
});
