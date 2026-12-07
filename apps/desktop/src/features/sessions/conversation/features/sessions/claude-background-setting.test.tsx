// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { render } from "../../desktop-reader-test-utils";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeBackgroundSetting } from "@agentkib/session-ui";

const request = vi.fn();

const status = (backgroundTasks: Record<string, unknown>) => ({
  backgroundTasks: {
    enabled: true,
    available: true,
    reason: null,
    minimumVersion: "2.1.299",
    cliVersion: "2.1.323",
    ...backgroundTasks,
  },
});
const label = "Let Claude Code run tasks in the background";

beforeEach(() => {
  vi.stubGlobal("agentkibDesktop", { claude: { request } });
  request.mockReset();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Claude Code background tasks setting", () => {
  it("renders a single clean row without static hint, and shows next-start feedback only after toggling a resident managed process", async () => {
    request.mockResolvedValueOnce(status({}));
    const { unmount } = render(<ClaudeBackgroundSetting locale="en-US" residentManagedProcess />);
    await act(async () => undefined);
    expect(request).toHaveBeenLastCalledWith({ operation: "background-tasks" });
    expect(screen.getByRole("heading", { name: "Controls" })).toBeInTheDocument();
    const toggle = screen.getByRole("switch", { name: label });
    expect(toggle).toBeChecked();
    expect(toggle).toBeEnabled();
    expect(screen.queryByText(/Quitting AgentKib stops them/)).not.toBeInTheDocument();
    expect(screen.queryByText("Applies on next start")).not.toBeInTheDocument();

    request.mockResolvedValueOnce(status({ enabled: false }));
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(request).toHaveBeenLastCalledWith({ operation: "background-tasks", enabled: false });
    expect(screen.getByRole("switch", { name: label })).not.toBeChecked();
    expect(screen.getByText("Applies on next start")).toBeVisible();

    // Closing and reopening clears the transient feedback.
    unmount();
    request.mockResolvedValueOnce(status({ enabled: false }));
    render(<ClaudeBackgroundSetting locale="en-US" residentManagedProcess />);
    await act(async () => undefined);
    expect(screen.queryByText("Applies on next start")).not.toBeInTheDocument();
  });

  it("omits next-start feedback when toggling without a resident managed Claude process", async () => {
    request.mockResolvedValueOnce(status({}));
    render(<ClaudeBackgroundSetting locale="en-US" residentManagedProcess={false} />);
    await act(async () => undefined);
    request.mockResolvedValueOnce(status({ enabled: false }));
    await act(async () => {
      fireEvent.click(screen.getByRole("switch", { name: label }));
    });
    expect(screen.getByRole("switch", { name: label })).not.toBeChecked();
    expect(screen.queryByText("Applies on next start")).not.toBeInTheDocument();
  });

  it("disables the toggle in place with a minimum-version tooltip when CLI is too old", async () => {
    request.mockResolvedValueOnce(
      status({ available: false, reason: "claude-cli-too-old", cliVersion: "2.1.263" }),
    );
    render(<ClaudeBackgroundSetting locale="en-US" />);
    await act(async () => undefined);
    const toggle = screen.getByRole("switch", { name: label });
    expect(toggle).not.toBeChecked();
    expect(toggle).toHaveAttribute("aria-disabled", "true");
    expect(toggle).toHaveAttribute("title", "Requires Claude Code 2.1.299 or later");
    expect(screen.queryByText(/Requires Claude Code/)).not.toBeInTheDocument();
  });

  it.each([false, true])(
    "keeps the switch disabled after a bridge failure (synchronous: %s)",
    async (synchronous) => {
      const error = new Error("Electron preload bridge is unavailable");
      if (synchronous)
        request.mockImplementationOnce(() => {
          throw error;
        });
      else request.mockRejectedValueOnce(error);
      render(<ClaudeBackgroundSetting locale="en-US" />);
      const toggle = screen.getByRole("switch", { name: label });
      expect(toggle).not.toHaveAttribute("title");
      await act(async () => undefined);
      expect(toggle).toHaveAttribute("aria-disabled", "true");
      expect(toggle).not.toHaveAttribute("title");
      fireEvent.click(toggle);
      expect(request).toHaveBeenCalledExactlyOnceWith({ operation: "background-tasks" });
    },
  );
});
