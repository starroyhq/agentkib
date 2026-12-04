// @vitest-environment node
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { describe, expect, it, vi } from "vitest";
import type { QuitRequest } from "../api";
import { createNativeQuitConfirmation, quitWithoutRenderer } from "./native-quit-confirmation";

const pending: QuitRequest = {
  ticket: "first",
  work: [
    {
      title: "Pending native work",
      agent: "deepseek-harness",
      resumable: false,
      reason: codes.quitWorkQueueUnconfirmed,
    },
  ],
};

describe("native quit confirmation", () => {
  it("uses the current locale, defaults to cancelling and never resumes manual items", async () => {
    const show = vi.fn().mockResolvedValue({ response: 1, checkboxChecked: true });
    const confirm = createNativeQuitConfirmation(() => "zh-Hant", show);
    await expect(confirm(pending)).resolves.toEqual({ resume: false });
    expect(show).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: "Pending native work",
        defaultId: 0,
        cancelId: 0,
      }),
    );
    expect(show.mock.calls[0]?.[0]).not.toHaveProperty("checkboxLabel");
  });

  it("admits only one dialog and does not confirm after its connection aborts", async () => {
    let complete!: (value: { response: number; checkboxChecked: boolean }) => void;
    const show = vi.fn(
      () =>
        new Promise<{ response: number; checkboxChecked: boolean }>((resolve) => {
          complete = resolve;
        }),
    );
    const confirm = createNativeQuitConfirmation(() => "en-US", show);
    const controller = new AbortController();
    const answer = confirm(pending, controller.signal);
    expect(confirm.isOpen()).toBe(true);
    await expect(confirm(pending)).resolves.toBeUndefined();
    controller.abort();
    complete({ response: 1, checkboxChecked: true });
    await expect(answer).resolves.toBeUndefined();
    expect(confirm.isOpen()).toBe(false);
    expect(show).toHaveBeenCalledOnce();
  });

  it("reopens for the fresh list if the confirmed ticket is refused", async () => {
    const latest = {
      ...pending,
      ticket: "new",
      work: [
        ...pending.work,
        {
          ...pending.work[0],
          title: "Just queued",
        },
      ],
    };
    const approve = vi.fn().mockRejectedValueOnce(new Error(codes.quitWorkQueueUnconfirmed));
    const confirm = vi.fn().mockResolvedValue({ resume: false });
    await quitWithoutRenderer(pending, async () => latest, confirm, approve);
    expect(confirm.mock.calls).toEqual([[pending], [latest]]);
    expect(approve.mock.calls).toEqual([
      [{ ticket: "first", resume: false }, false],
      [{ ticket: "new", resume: false }, false],
    ]);
  });

  it("leaves the runtime running when the user cancels", async () => {
    const approve = vi.fn();
    await quitWithoutRenderer(pending, vi.fn(), vi.fn(), approve);
    expect(approve).not.toHaveBeenCalled();
  });

  it.each([undefined, codes.quitWorkQueueUnconfirmed])(
    "retains direct exit for empty or unconfirmed queues (%s)",
    async (reason) => {
      const confirm = vi.fn();
      const approve = vi.fn();
      await quitWithoutRenderer({ work: [], ticket: "first", reason }, vi.fn(), confirm, approve);
      expect(confirm).not.toHaveBeenCalled();
      expect(approve).toHaveBeenCalledWith(undefined, true);
    },
  );
});
