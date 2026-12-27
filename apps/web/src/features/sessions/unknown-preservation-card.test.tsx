// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  toUnknownPreservationProjection,
  type UnknownPreservationProjection,
  UnknownPreservationCard,
} from "@agentkib/session-ui";
const draft = { text: "draft body", items: ["notes.md"] } as const;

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

  it("requires a new intent action and preserves the old root", () => {
    const onNewIntent = vi.fn();
    const { container } = render(
      <UnknownPreservationCard
        projection={projection("awaiting-explicit-action", { explicitNewIntentAvailable: true })}
        locale="en-US"
        onNewIntent={onNewIntent}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Send as a new request" }));
    expect(onNewIntent).toHaveBeenCalledOnce();
    expect(container.querySelectorAll("[data-session-preservation-root]")).toHaveLength(1);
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
});

it("adapts moving backend fields into the stable UI projection", () => {
  expect(
    toUnknownPreservationProjection({
      state: "manual-hold",
      draftProjection: { text: "draft body", items: ["notes.md", 42] },
      recheckAvailable: true,
      explicitNewIntentAvailable: true,
    }),
  ).toEqual({
    state: "manual-hold",
    draft: { text: "draft body", items: ["notes.md"] },
    recheckAvailable: true,
    explicitNewIntentAvailable: true,
  });
  expect(toUnknownPreservationProjection({ state: "succeeded" })).toBeUndefined();
});
