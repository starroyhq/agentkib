// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  ApiError,
  REMOTE_ERROR_CODES,
  WebClient,
  type SessionSettings,
} from "@agentkib/web-client";
import { useSessionComposerModelDraft } from "../../../../../../../../packages/session-ui/src/composer-model-draft";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function fixture({ settingsAvailable = true, initiallyActive = true, idleGrant = false } = {}) {
  const client = new WebClient();
  const readSettings = vi.fn(async () => {});
  const write = vi.fn<Parameters<typeof useSessionComposerModelDraft>[0]["write"]>(async () => ({
    appliesTo: "next-turn",
    revision: 5,
    settings: { model: "beta", effort: "low" },
  }));
  const initial: SessionSettings = {
    sessionId: "devin-session",
    revision: 3,
    available: true,
    applicationStatus: "confirmed",
    current: { modelId: "alpha", effort: "high" },
    defaults: {},
    writable: {
      model: { available: true },
      effort: { available: true },
      policy: { available: false },
      mode: { available: false },
      serviceTier: { available: false },
      restoreDefaults: { available: false },
    },
    options: { models: [], policies: [], serviceTiers: [] },
  };
  type Observation = { observed?: SessionSettings; turnActive?: boolean };
  const initialProps: Observation = {
    observed: settingsAvailable ? initial : undefined,
    turnActive: initiallyActive,
  };
  const view = renderHook(
    ({ observed, turnActive = true }: Observation) =>
      useSessionComposerModelDraft({
        client,
        sessionId: initial.sessionId,
        historyScope: "paired-session",
        settingsExecutionScope: "managed-owner",
        runtime: { bootId: "boot", bindRevision: turnActive || idleGrant },
        observed,
        ready: true,
        write,
        readSettings,
        modelWriteInFlight: useRef(false),
        modelReceiptRevision: useRef<number | undefined>(undefined),
        settingsReadVersion: useRef(0),
        setSettingsSource: () => {},
      }),
    { initialProps },
  );
  return { ...view, initial, write, readSettings };
}

it.each(["model", "effort"] as const)(
  "does not commit a staged model after another device changes the %s before the debounce",
  async (field) => {
    vi.useFakeTimers();
    const { result, rerender, initial, write, readSettings } = fixture();
    act(() => result.current.stage({ model: "beta", effort: "low" }));
    rerender({
      observed: {
        ...initial,
        revision: 4,
        selected:
          field === "model"
            ? { modelId: "nova", effort: "high" }
            : { modelId: "alpha", effort: "medium" },
      },
    });
    await act(async () => vi.advanceTimersByTimeAsync(300));

    expect(write).not.toHaveBeenCalled();
    expect(readSettings).toHaveBeenCalledOnce();
    expect(result.current.refusedField).toBe("conflict");
    expect(result.current.canRetry).toBe(false);

    act(() => result.current.stage({ model: "beta", effort: "low" }));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(write).toHaveBeenCalledExactlyOnceWith(
      { model: "beta", effort: "low" },
      expect.objectContaining({ boundRevision: 4 }),
    );
  },
);

it.each(["model", "effort", "permission", "no evidence"] as const)(
  "rechecks an idle model choice after the next turn starts (%s)",
  async (change) => {
    vi.useFakeTimers();
    const { result, rerender, initial, write, readSettings } = fixture({
      initiallyActive: false,
      settingsAvailable: change !== "no evidence",
    });
    act(() => result.current.stage({ model: "beta", effort: "low" }));
    rerender({ observed: { ...initial, revision: 4 }, turnActive: true });
    rerender({
      observed: {
        ...initial,
        revision: 5,
        selected: {
          modelId: change === "model" ? "nova" : initial.current.modelId,
          effort: change === "effort" ? "medium" : initial.current.effort,
          permissionMode: "read-only",
        },
      },
      turnActive: true,
    });
    await act(async () => vi.advanceTimersByTimeAsync(300));

    if (change === "permission") {
      expect(write).toHaveBeenCalledExactlyOnceWith(
        { model: "beta", effort: "low" },
        expect.objectContaining({ boundRevision: 5 }),
      );
      expect(result.current.refusedField).toBeUndefined();
    } else {
      expect(write).not.toHaveBeenCalled();
      expect(readSettings).toHaveBeenCalledOnce();
      expect(result.current.refusedField).toBe("conflict");
    }
  },
);

it.each([false, true])(
  "binds an idle model choice only with the host settings grant (%s)",
  async (idleGrant) => {
    vi.useFakeTimers();
    const { result, rerender, initial, write, readSettings } = fixture({
      initiallyActive: false,
      idleGrant,
    });
    act(() => result.current.stage({ model: "beta", effort: "low" }));
    rerender({
      observed: {
        ...initial,
        revision: 4,
        selected: { ...initial.current, modelId: "nova" },
      },
      turnActive: false,
    });
    await act(async () => vi.advanceTimersByTimeAsync(300));
    if (idleGrant) {
      expect(write).not.toHaveBeenCalled();
      expect(readSettings).toHaveBeenCalledOnce();
      expect(result.current.refusedField).toBe("conflict");
    } else {
      expect(write).toHaveBeenCalledExactlyOnceWith(
        { model: "beta", effort: "low" },
        expect.objectContaining({ boundRevision: undefined }),
      );
    }
  },
);

it("updates a staged choice against new evidence when its selected settings did not change", async () => {
  vi.useFakeTimers();
  const { result, rerender, initial, write } = fixture();
  act(() => result.current.stage({ model: "beta", effort: "low" }));
  rerender({
    observed: {
      ...initial,
      revision: 4,
      selected: { ...initial.current, permissionMode: "read-only" },
    },
  });
  await act(async () => vi.advanceTimersByTimeAsync(300));
  expect(write).toHaveBeenCalledExactlyOnceWith(
    { model: "beta", effort: "low" },
    expect.objectContaining({ boundRevision: 4 }),
  );
});

it("does not borrow settings evidence that arrived after the first choice", async () => {
  vi.useFakeTimers();
  const { result, rerender, initial, write, readSettings } = fixture({ settingsAvailable: false });
  act(() => result.current.stage({ model: "beta", effort: "low" }));
  rerender({ observed: { ...initial, revision: 4 } });
  await act(async () => vi.advanceTimersByTimeAsync(300));
  expect(write).not.toHaveBeenCalled();
  expect(readSettings).toHaveBeenCalledOnce();
  expect(result.current.refusedField).toBe("conflict");
});

it.each([false, true])(
  "requires another explicit choice after the host rejects the bound revision (late receipt: %s)",
  async (late) => {
    vi.useFakeTimers();
    const { result, write, readSettings } = fixture();
    const reason = REMOTE_ERROR_CODES.settingsChanged;
    write.mockResolvedValueOnce(late ? undefined : new ApiError(409, reason, "not-dispatched"));
    act(() => result.current.stage({ model: "beta" }));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    if (late) {
      expect(result.current.refusedField).toBeUndefined();
      await act(async () => {
        write.mock.calls[0]![1]!.settled!({ status: "not-dispatched", reason });
      });
    }
    expect(result.current.refusedField).toBe("conflict");
    expect(result.current.canRetry).toBe(false);
    expect(readSettings).toHaveBeenCalledOnce();
    await act(async () => result.current.flush(true));
    expect(write).toHaveBeenCalledOnce();
  },
);

it.each([false, true])(
  "uses the confirmed first write for a second choice only without a newer conflicting observation (%s)",
  async (changedElsewhere) => {
    vi.useFakeTimers();
    const { result, rerender, initial, write, readSettings } = fixture();
    let reply!: (value: unknown) => void;
    write.mockReturnValueOnce(new Promise((resolve) => (reply = resolve)));
    let settled: Promise<boolean>;
    act(() => {
      result.current.stage({ model: "beta", effort: "low" });
      settled = result.current.flush();
    });
    expect(write).toHaveBeenNthCalledWith(
      1,
      { model: "beta", effort: "low" },
      expect.objectContaining({ boundRevision: 3 }),
    );
    act(() => result.current.stage({ model: "gamma", effort: "low" }));
    if (changedElsewhere)
      rerender({
        observed: { ...initial, revision: 5, selected: { modelId: "nova", effort: "low" } },
      });

    await act(async () => {
      reply({
        appliesTo: "next-turn",
        revision: 4,
        settings: { model: "beta", effort: "low" },
      });
      expect(await settled).toBe(!changedElsewhere);
    });
    if (changedElsewhere) {
      expect(write).toHaveBeenCalledTimes(1);
      expect(readSettings).toHaveBeenCalledOnce();
      expect(result.current.refusedField).toBe("conflict");
    } else {
      expect(write).toHaveBeenNthCalledWith(
        2,
        { model: "gamma" },
        expect.objectContaining({ boundRevision: 4 }),
      );
      expect(result.current.refusedField).toBeUndefined();
    }
  },
);
