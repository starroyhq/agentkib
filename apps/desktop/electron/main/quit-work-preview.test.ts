// @vitest-environment node
import { REMOTE_ERROR_CODES as codes } from "@agentkib/runtime-protocol";
import { expect, it, vi } from "vitest";
import { admitRuntimeQuit, readDesktopQuitWork } from "./quit-work-preview";
import { RuntimeRequestError } from "./runtime-host";

const active = {
  id: "local-active",
  workspace_id: "workspace",
  agent: "codex",
  title: "In progress",
  availability: "readable",
  continuation: { status: "running", executionLocation: "agentkib" },
};

it("preserves the catalog warning without a continuation ticket when preparation fails", async () => {
  const prepare = vi.fn().mockRejectedValue(new Error("private unsafe error"));
  const catalog = vi.fn().mockResolvedValue([active]);
  expect(await readDesktopQuitWork({ prepare, catalog })).toEqual({
    work: [{ title: "In progress", agent: "codex" }],
    reason: codes.quitWorkPlanUnavailable,
  });
  prepare.mockRejectedValue(new RuntimeRequestError({ code: -32601, message: "Method not found" }));
  expect(await readDesktopQuitWork({ prepare, catalog })).toEqual({
    work: [{ title: "In progress", agent: "codex" }],
  });
});

it("neither prepares nor shows a warning when another desktop owns the runtime", async () => {
  const prepare = vi.fn();
  const catalog = vi.fn();
  expect(await readDesktopQuitWork({ prepare, catalog, peers: async () => 1 })).toEqual({
    work: [],
  });
  expect(prepare).not.toHaveBeenCalled();
  expect(catalog).not.toHaveBeenCalled();
});

it("reports a read timeout with no stale ticket", async () => {
  const prepared = new Promise<never>(() => undefined);
  const prepare = vi.fn(() => prepared);
  const catalog = vi.fn();
  expect(await readDesktopQuitWork({ prepare, catalog }, 1)).toEqual({
    reason: codes.deadlineExceeded,
    work: [],
  });
  expect(catalog).not.toHaveBeenCalled();
});

it("preserves a partial plan and its ticket while recovering running work from the catalog", async () => {
  const partial = {
    ticket: "partial-preview",
    resumeByDefault: false,
    reason: codes.quitWorkPlanUnavailable,
    work: [
      {
        id: "native-queue",
        title: "Pending native work",
        agent: "deepseek-harness",
        resumable: false,
        reason: codes.quitWorkQueueUnconfirmed,
      },
    ],
  };
  const { id: _id, ...nativeItem } = partial.work[0]!;
  const retained = { ...partial, work: [nativeItem] };
  const prepare = async () => partial;
  const withCatalog = {
    ...retained,
    work: [...retained.work, { title: "In progress", agent: "codex" }],
  };
  await expect(readDesktopQuitWork({ prepare, catalog: async () => [active] })).resolves.toEqual(
    withCatalog,
  );
  await expect(
    readDesktopQuitWork(
      {
        prepare,
        catalog: () => new Promise(() => undefined),
      },
      10,
    ),
  ).resolves.toEqual(retained);
});

it("carries the verified empty ticket so an ordinary quit can retire the previous batch", async () => {
  const preview = { ticket: "verified-empty", resumeByDefault: false, work: [] };
  const catalog = vi.fn();
  expect(await readDesktopQuitWork({ prepare: async () => preview, catalog })).toEqual(preview);
  expect(catalog).not.toHaveBeenCalled();
});

it("carries the host ticket when it cannot read the native queue", async () => {
  const prepare = vi.fn().mockResolvedValue({
    ticket: "unknown-queue",
    resumeByDefault: false,
    work: [],
    reason: codes.quitWorkQueueUnconfirmed,
  });
  const catalog = vi.fn();
  expect(await readDesktopQuitWork({ prepare, catalog })).toEqual({
    ticket: "unknown-queue",
    resumeByDefault: false,
    work: [],
    reason: codes.quitWorkQueueUnconfirmed,
  });
  expect(catalog).not.toHaveBeenCalled();
});

it("bounds host admission and allows an exit that already accepted missing evidence", async () => {
  vi.useFakeTimers();
  try {
    const request = vi.fn(() => new Promise<never>(() => undefined));
    const approved = expect(
      admitRuntimeQuit({ request }, true, { allowUnconfirmed: true, deadline: 20 }),
    ).resolves.toBeUndefined();
    const automatic = expect(admitRuntimeQuit({ request }, true, { deadline: 20 })).rejects.toThrow(
      codes.quitWorkQueueUnconfirmed,
    );
    await vi.advanceTimersByTimeAsync(20);
    await Promise.all([approved, automatic]);
    expect(request).toHaveBeenNthCalledWith(1, "quitWork.prepare", {
      admission: { reserve: true, allowUnconfirmed: true },
    });
  } finally {
    vi.useRealTimers();
  }
});

it("uses the confirmed or unavailable-renderer fallback for an unreachable host, not for a refusal", async () => {
  const request = vi.fn().mockRejectedValueOnce(new Error("host disconnected"));
  await expect(
    admitRuntimeQuit({ request }, false, { allowUnconfirmed: true }),
  ).resolves.toBeUndefined();
  request.mockResolvedValueOnce({ allowed: false });
  await expect(admitRuntimeQuit({ request }, false, { allowUnconfirmed: true })).rejects.toThrow(
    codes.quitWorkQueueUnconfirmed,
  );
});

it("releases an automatic quit reservation that arrived after the deadline", async () => {
  vi.useFakeTimers();
  try {
    let resolveLate!: (reply: { allowed: true }) => void;
    const late = new Promise<{ allowed: true }>((resolve) => {
      resolveLate = resolve;
    });
    const request = vi.fn().mockReturnValueOnce(late).mockResolvedValueOnce(null);
    const timedOut = expect(admitRuntimeQuit({ request }, true, { deadline: 20 })).rejects.toThrow(
      codes.quitWorkQueueUnconfirmed,
    );
    await vi.advanceTimersByTimeAsync(20);
    await timedOut;
    expect(request).toHaveBeenCalledTimes(1);
    resolveLate({ allowed: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenNthCalledWith(2, "quitWork.prepare", { cancelAdmission: true });
  } finally {
    vi.useRealTimers();
  }
});
