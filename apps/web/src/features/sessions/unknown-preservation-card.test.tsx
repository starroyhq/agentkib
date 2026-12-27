// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  toUnknownPreservationProjection,
  type UnknownPreservationProjection,
  UnknownPreservationCard,
  SessionReader as SharedSessionReader,
} from "@agentkib/session-ui";
import { render as renderWithSessionPlatform } from "@/features/conversation/web-reader-test-utils";
import { dictionaries } from "@/features/conversation/i18n";
const draft = {
  text: "draft body",
  items: [{ id: "reference-1", label: "notes.md", kind: "reference" as const }],
} as const;

function projection(
  state: UnknownPreservationProjection["state"],
  overrides: Partial<UnknownPreservationProjection> = {},
): UnknownPreservationProjection {
  return {
    state,
    source: "来源待核",
    draft,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("UnknownPreservationCard", () => {
  it.each([
    "unknown-unproven",
    "unknown-fenced",
    "observed-but-unsettled",
    "awaiting-explicit-action",
    "manual-hold",
  ] as const)("renders one preservation root for %s", (state) => {
    const { container } = render(
      <UnknownPreservationCard projection={projection(state)} locale="en-US" />,
    );
    const roots = container.querySelectorAll(
      `[data-session-preservation-root][data-session-preservation-state="${state}"]`,
    );
    expect(roots).toHaveLength(1);
    expect(roots[0]).toContainElement(screen.getByRole("status"));
    expect(roots[0]?.querySelector("[data-session-preservation-source]")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  });

  it("copies the exact client draft and excludes state metadata", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    render(<UnknownPreservationCard projection={projection("unknown-unproven")} locale="en-US" />);

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("draft body");
    expect(writeText).not.toHaveBeenCalledWith(expect.stringContaining("unconfirmed"));
  });

  it.each(["unknown-unproven", "unknown-fenced", "observed-but-unsettled", "manual-hold"] as const)(
    "shows the duplicate-execution risk before a new intent for %s",
    (state) => {
      const onNewIntent = vi.fn();
      const { container } = render(
        <UnknownPreservationCard
          projection={projection(state, { explicitNewIntentAvailable: true })}
          locale="en-US"
          onNewIntent={onNewIntent}
        />,
      );

      const risk = container.querySelector("[data-session-preservation-risk]");
      const newIntent = screen.getByRole("button", { name: "Send as a new request" });
      expect(risk).not.toBeNull();
      expect(risk?.compareDocumentPosition(newIntent) ?? 0).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(newIntent).toBeDisabled();
      fireEvent.click(screen.getByRole("checkbox", { name: "I understand it may run twice" }));
      expect(newIntent).toBeEnabled();
      fireEvent.click(newIntent);
      expect(onNewIntent).toHaveBeenCalledOnce();
      expect(container.querySelectorAll("[data-session-preservation-root]")).toHaveLength(1);
    },
  );

  it("does not offer a recheck button when manual hold has no capability", () => {
    render(<UnknownPreservationCard projection={projection("manual-hold")} locale="en-US" />);
    expect(screen.queryByRole("button", { name: "Recheck" })).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Manual verification");
  });

  it("offers only the read-only recheck action when manual hold allows it", () => {
    const onRecheck = vi.fn();
    render(
      <UnknownPreservationCard
        projection={projection("manual-hold", { recheckAvailable: true })}
        locale="en-US"
        onRecheck={onRecheck}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Recheck" }));
    expect(onRecheck).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });

  it("shows an honest unrecoverable state after the client draft is gone", () => {
    const { container } = render(
      <UnknownPreservationCard
        projection={projection("unknown-unproven", { draft: undefined })}
        locale="en-US"
      />,
    );
    expect(container.querySelector("[data-session-preservation-draft]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("unconfirmed");
  });

  it("locks every ordinary entry point while preserving structured items", () => {
    const { container } = render(
      <UnknownPreservationCard
        projection={projection("observed-but-unsettled", {
          version: "runtime-7",
          integrity: "partial",
          draft: {
            text: "draft body",
            items: [
              { id: "file-1", label: "report.png", kind: "attachment" },
              { id: "ref-1", label: "line 4", kind: "reference" },
            ],
          },
        })}
        locale="en-US"
      />,
    );
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(container.querySelector('[data-session-preservation-action="retry"]')).toBeNull();
    expect(container.querySelector('[data-session-preservation-action="queue-add"]')).toBeNull();
    expect(container.querySelector('[data-session-preservation-action="steer"]')).toBeNull();
    expect(container.querySelector('[data-session-preservation-action="stop"]')).toBeNull();
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(container.querySelector('[aria-label="Add attachments"]')).toBeNull();
    expect(container.querySelector('[aria-label="Quote selection"]')).toBeNull();
    expect(screen.getByText("report.png")).toBeVisible();
    expect(screen.getByText("line 4")).toBeVisible();
    expect(
      container.querySelector('[data-session-preservation-version][aria-label="Evidence version"]'),
    ).toHaveTextContent("runtime-7");
    expect(
      container.querySelector('[data-session-preservation-integrity][aria-label="Read integrity"]'),
    ).toHaveTextContent("partial");
    expect(container.querySelector('li[role="listitem"][aria-label="report.png"]')).not.toBeNull();
    expect(container.querySelector('li[role="listitem"][aria-label="line 4"]')).not.toBeNull();
  });

  it("keeps the same protection when mounted through the real SessionReader tree", () => {
    const control = vi.fn();
    const onNewIntent = vi.fn();
    const session = {
      selected: "first",
      access: {
        status: "approved",
        protocolVersion: 2,
        experimentalEnabled: true,
        device: { id: "browser", accessMode: "full", send: true },
      },
      current: {
        id: "first",
        agent: "antigravity",
        workspace_id: "workspace",
        availability: "readable",
      },
      t: dictionaries["en-US"],
      locale: "en-US",
      page: { events: [], warnings: [] },
      scroll: { current: null },
      earlier: vi.fn(),
      historySearchOpen: false,
      online: true,
      live: {
        sessionId: "first",
        status: "idle",
        revision: 1,
        sendEnabled: false,
        approvals: [],
        questions: [],
      },
      message: "draft body",
      setMessage: vi.fn(),
      control,
      canSend: false,
      canStop: false,
      refresh: vi.fn(),
      setHistoryReferences: vi.fn(),
      sourceTitle: vi.fn(),
      client: {},
    };

    renderWithSessionPlatform(
      <SharedSessionReader
        session={session as never}
        agent="Antigravity"
        addContextLabel="Add context"
        explainReason={(reason) => reason}
        composerBanner={false}
        queue={{}}
        Transcript={() => null}
        Operations={() => null}
        Composer={() => (
          <UnknownPreservationCard
            projection={projection("unknown-unproven", { explicitNewIntentAvailable: true })}
            locale="en-US"
            onNewIntent={onNewIntent}
          />
        )}
        ContextUsage={() => null}
      />,
    );

    expect(document.querySelector("[data-session-preservation-root]")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
    const newIntent = screen.getByRole("button", { name: "Send as a new request" });
    expect(newIntent).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "I understand it may run twice" }));
    fireEvent.click(newIntent);
    expect(onNewIntent).toHaveBeenCalledOnce();
  });
});

it("adapts moving backend fields into the stable UI projection", () => {
  expect(
    toUnknownPreservationProjection({
      state: "manual-hold",
      draftProjection: {
        text: "draft body",
        items: [
          { id: "notes", kind: "reference", label: "notes.md" },
          { id: "image", kind: "attachment", name: "shot.png" },
        ],
      },
      version: "runtime-7",
      integritySummary: "partial",
      recheckAvailable: true,
      explicitNewIntentAvailable: true,
    }),
  ).toEqual({
    state: "manual-hold",
    draft: {
      text: "draft body",
      items: [
        { id: "notes", kind: "reference", label: "notes.md" },
        { id: "image", kind: "attachment", label: "shot.png" },
      ],
    },
    version: "runtime-7",
    integrity: "partial",
    recheckAvailable: true,
    explicitNewIntentAvailable: true,
  });
  expect(toUnknownPreservationProjection({ state: "succeeded" })).toBeUndefined();
});
