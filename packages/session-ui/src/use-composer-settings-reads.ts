import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { ApiError, type Live, type SessionSettings } from "@agentkib/web-client";

type FailedRead = { generation: number; observation?: number };

export function modelReadDenied(error: unknown) {
  return error instanceof ApiError && [401, 403, 404, 410].includes(error.status);
}

export function useComposerSettingsReadback(
  observation: number | undefined,
  generation: RefObject<number>,
) {
  const observed = useRef(observation);
  observed.current = observation;
  const [failure, setFailure] = useState<FailedRead>();
  const [pending, setPending] = useState<FailedRead>();
  const [settledGeneration, setSettledGeneration] = useState<number>();
  const read = useCallback(
    async (load: () => Promise<SessionSettings>, current: () => boolean) => {
      const start = { generation: generation.current, observation: observed.current };
      setPending(start);
      try {
        const value = await load();
        if (current()) setFailure(undefined);
        return value;
      } catch (error) {
        if (current()) setFailure(modelReadDenied(error) ? undefined : start);
        throw error;
      } finally {
        if (generation.current === start.generation) setSettledGeneration(start.generation);
        setPending((active) => (active === start ? undefined : active));
      }
    },
    [generation],
  );
  return {
    read,
    reading: pending?.generation === generation.current && settledGeneration !== generation.current,
    retry:
      observation !== undefined &&
      failure?.generation === generation.current &&
      failure.observation !== observation
        ? failure
        : undefined,
  };
}

export function useComposerRevisionReads({
  ready,
  live,
  selected,
  load,
  retry,
  runningSettings,
  desktop,
  desktopGoalDialog,
  desktopApplyingStartupGoal,
  changingSettings,
  acknowledgedRevision,
  modelWriteInFlight,
}: {
  ready: boolean;
  live?: Live;
  selected: string;
  load(background: boolean, section?: "settings" | "goal"): Promise<void>;
  retry?: FailedRead;
  runningSettings: boolean;
  desktop: boolean;
  desktopGoalDialog?: string;
  desktopApplyingStartupGoal: boolean;
  changingSettings: RefObject<boolean>;
  acknowledgedRevision?: RefObject<number | undefined>;
  modelWriteInFlight?: RefObject<boolean>;
}) {
  const revision = live?.sessionId === selected ? live.revision : undefined;
  const idle = live?.status === "idle";
  useEffect(() => {
    // Idle revisions calibrate the CAS for settings and goals. Live updates
    // during a turn matter only when the current host offers settings writes.
    if (
      !ready ||
      revision == null ||
      (!idle && !runningSettings) ||
      revision === acknowledgedRevision?.current ||
      modelWriteInFlight?.current
    )
      return;
    const readGoal =
      idle &&
      (desktop
        ? desktopGoalDialog === "goal" || desktopApplyingStartupGoal
        : !changingSettings.current);
    void load(true, readGoal ? undefined : "settings");
  }, [
    ready,
    revision,
    idle,
    runningSettings,
    load,
    desktop,
    desktopGoalDialog,
    desktopApplyingStartupGoal,
    changingSettings,
    acknowledgedRevision,
    modelWriteInFlight,
  ]);

  useEffect(() => {
    // A later host state can recover a failed read at the same revision.
    // Typing, token output and the failed request itself don't create retries.
    if (ready && revision != null && (idle || runningSettings) && retry)
      void load(true, "settings");
  }, [ready, revision, idle, runningSettings, retry, load]);
}
