// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  toUnknownPreservationProjection,
  type UnknownPreservationProjection,
  UnknownPreservationCard,
  SessionComposer as SharedSessionComposer,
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

  it("resets risk confirmation when the evidence snapshot changes", () => {
    const onNewIntent = vi.fn();
    const view = render(
      <UnknownPreservationCard
        projection={projection("unknown-unproven", {
          version: "runtime-7",
          integrity: "complete",
          explicitNewIntentAvailable: true,
        })}
        locale="en-US"
        onNewIntent={onNewIntent}
      />,
    );
    const checkbox = screen.getByRole("checkbox", { name: "I understand it may run twice" });
    const newIntent = screen.getByRole("button", { name: "Send as a new request" });
    fireEvent.click(checkbox);
    expect(newIntent).toBeEnabled();

    view.rerender(
      <UnknownPreservationCard
        projection={projection("unknown-unproven", {
          version: "runtime-8",
          integrity: "complete",
          explicitNewIntentAvailable: true,
        })}
        locale="en-US"
        onNewIntent={onNewIntent}
      />,
    );
    expect(
      screen.getByRole("checkbox", { name: "I understand it may run twice" }),
    ).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Send as a new request" })).toBeDisabled();

    fireEvent.click(screen.getByRole("checkbox", { name: "I understand it may run twice" }));
    view.rerender(
      <UnknownPreservationCard
        projection={projection("unknown-unproven", {
          version: "runtime-8",
          integrity: "partial",
          explicitNewIntentAvailable: true,
        })}
        locale="en-US"
        onNewIntent={onNewIntent}
      />,
    );
    expect(
      screen.getByRole("checkbox", { name: "I understand it may run twice" }),
    ).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Send as a new request" })).toBeDisabled();
  });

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
          relatedContent: [
            {
              id: "related-1",
              label: "maybe.png",
              kind: "attachment",
              mime: "image/png",
              size: 42,
              hash: "sha256:abc",
              version: "artifact-v2",
              observed: true,
            },
          ],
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
    expect(
      container.querySelector(
        '[data-session-preservation-related][aria-label="Related activity (unattributed)"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector('li[data-session-preservation-related-item][aria-label="maybe.png"]'),
    ).not.toBeNull();
    expect(container.querySelector("[data-session-preservation-item-mime]")).toHaveAttribute(
      "aria-label",
      "Type: image/png",
    );
    expect(container.querySelector("[data-session-preservation-item-size]")).toHaveAttribute(
      "aria-label",
      "Size: 42",
    );
    expect(container.querySelector("[data-session-preservation-item-hash]")).toHaveAttribute(
      "aria-label",
      "Integrity summary: sha256:abc",
    );
  });

  it("mounts the card through the production SessionComposer", () => {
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
      historyReferences: [],
      setHistoryReferences: vi.fn(),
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
      control: vi.fn(),
      canSend: false,
      canStop: false,
      controlReady: false,
      busy: false,
      online: true,
      refresh: vi.fn(),
      sourceTitle: vi.fn(),
      client: {},
    };
    renderWithSessionPlatform(
      <SharedSessionComposer
        session={session as never}
        panels={null}
        display={{ label: "", reason: "", tone: "muted" }}
        Controls={() => null}
        TurnNotice={() => null}
        unknownPreservation={projection("unknown-unproven", { explicitNewIntentAvailable: true })}
        onUnknownNewIntent={vi.fn()}
      />,
    );
    expect(document.querySelector("[data-session-preservation-root]")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  });
});

it("adapts moving backend fields into the stable UI projection", () => {
  expect(
    toUnknownPreservationProjection({
      state: "manual-hold",
      draftProjection: {
        text: "draft body",
        items: [
          { id: "notes", kind: "reference", label: "notes.md", version: "draft-v1" },
          { id: "image", kind: "attachment", name: "shot.png" },
        ],
      },
      version: "runtime-7",
      evidenceVersion: "ledger-v3",
      unknownSince: 1700000000000,
      observationSequence: 12,
      preservationReason: "control-outcome-unconfirmed",
      capabilityReason: "session-read-only",
      preservationSource: "managed-ledger",
      observationWindow: "runtime-boot-7",
      integritySummary: "partial",
      relatedContentProjection: [
        {
          id: "related",
          kind: "reference",
          title: "other.md",
          observed: true,
          mime: "text/markdown",
          size: 12,
          hash: "sha256:def",
          version: "ref-v3",
        },
      ],
      recheckAvailable: true,
      explicitNewIntentAvailable: true,
    }),
  ).toEqual({
    state: "manual-hold",
    draft: {
      text: "draft body",
      items: [
        { id: "notes", kind: "reference", label: "notes.md", version: "draft-v1" },
        { id: "image", kind: "attachment", label: "shot.png" },
      ],
    },
    version: "runtime-7",
    evidenceVersion: "ledger-v3",
    unknownSince: 1700000000000,
    observationSequence: 12,
    preservationReason: "control-outcome-unconfirmed",
    capabilityReason: "session-read-only",
    preservationSource: "managed-ledger",
    observationWindow: "runtime-boot-7",
    integrity: "partial",
    relatedContent: [
      {
        id: "related",
        kind: "reference",
        label: "other.md",
        observed: true,
        mime: "text/markdown",
        size: 12,
        hash: "sha256:def",
        version: "ref-v3",
      },
    ],
    recheckAvailable: true,
    explicitNewIntentAvailable: true,
  });
  expect(toUnknownPreservationProjection({ state: "succeeded" })).toBeUndefined();
});
