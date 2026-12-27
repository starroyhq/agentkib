// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { conversationWords } from "@/core/i18n";
import { render } from "@/features/sessions/conversation/desktop-reader-test-utils";
import { SessionReader } from "./desktop-session-reader";
import { useSession } from "../../desktop-session-context";

vi.mock("../../desktop-session-context", () => ({ useSession: vi.fn() }));
vi.mock("./desktop-session-operations", () => ({ DesktopSessionOperations: () => null }));

let state: ReturnType<typeof useSession>;

beforeEach(() => {
  state = {
    selected: "first",
    access: {
      status: "approved",
      protocolVersion: 2,
      experimentalEnabled: true,
      device: { id: "desktop", accessMode: "full", send: true },
    },
    current: {
      id: "first",
      agent: "antigravity",
      workspace_id: "workspace",
      availability: "readable",
    },
    t: conversationWords("en-US"),
    locale: "en-US",
    page: { events: [], warnings: [] },
    scroll: { current: null },
    historyReferences: [],
    online: true,
    live: {
      sessionId: "first",
      status: "outcome-unknown",
      reason: "control-outcome-unconfirmed",
      preservationState: "unknown-unproven",
      requestId: "desktop-unknown-request",
      draftProjection: { text: "Desktop unknown draft", items: [] },
      explicitNewIntentAvailable: true,
      revision: 1,
      sendEnabled: false,
      approvals: [],
      questions: [],
    },
    message: "Desktop unknown draft",
    setMessage: vi.fn(),
    setHistoryReferences: vi.fn(),
    control: vi.fn(),
    canSend: false,
    canStop: false,
    controlReady: false,
    busy: false,
    refresh: vi.fn(),
    sourceTitle: vi.fn(),
    client: {},
  } as unknown as ReturnType<typeof useSession>;
  vi.mocked(useSession).mockImplementation(() => state);
});

afterEach(() => cleanup());

describe("unknown preservation binding in the production Desktop SessionReader", () => {
  it("uses the real desktop composer entry for an unknown live state", () => {
    const onContinueInNewSession = vi.fn();
    const view = render(<SessionReader onContinueInNewSession={onContinueInNewSession} />);

    expect(view.container.querySelector("[data-session-preservation-root]")).not.toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Send outcome unconfirmed");
    expect(screen.getByText("Desktop unknown draft")).toBeVisible();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  });
});
