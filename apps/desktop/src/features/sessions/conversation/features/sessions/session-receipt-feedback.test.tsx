// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SessionReceiptRecovery, type SessionReceiptRecoveryProps } from "@agentkib/session-ui";
import { render } from "../../desktop-reader-test-utils";

afterEach(cleanup);

it("renders no manual continue or reconcile action while keeping surrounding controls enabled", () => {
  const receipt = {
    requestId: crypto.randomUUID(),
    sessionId: "session",
    kind: "reconcile",
  } as const;
  const continueOutcome = vi.fn();
  const recovery = (busy: boolean) => {
    const session: SessionReceiptRecoveryProps["session"] = {
      selectedOutcomes: [receipt],
      locale: "en-US",
      busy,
      canContinueOutcome: () => true,
      continueOutcome,
    };
    return (
      <div>
        <button type="button">View session</button>
        <SessionReceiptRecovery session={session} renderContent={(content) => content} />
      </div>
    );
  };
  const view = render(recovery(true));
  expect(screen.getByRole("button", { name: "View session" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Reconcile outcome" })).not.toBeInTheDocument();

  view.rerender(recovery(false));
  expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Reconcile outcome" })).not.toBeInTheDocument();
  expect(continueOutcome).not.toHaveBeenCalled();
});
