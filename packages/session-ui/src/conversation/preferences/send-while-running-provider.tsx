import {
  DEFAULT_SEND_WHILE_RUNNING,
  isSendWhileRunning,
  type SendWhileRunning,
  type SendWhileRunningWrite,
} from "@agentkib/web-client";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

const RENDERER_KEY = "agentkib.send-while-running";
const readRetryDelays = [500, 1000, 2000, 4000];

// Compatibility: Import the old renderer choice only while the host has no saved value.
function readRendererPreference() {
  try {
    const value = localStorage.getItem(RENDERER_KEY);
    return isSendWhileRunning(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

type Source = {
  sendWhileRunningPreference(
    update?: SendWhileRunningWrite,
    signal?: AbortSignal,
  ): Promise<{ preference: SendWhileRunning | null }>;
  onSendWhileRunningChanged(listener: () => void): () => void;
  observed?(): boolean;
};

const initial = {
  mode: DEFAULT_SEND_WHILE_RUNNING,
  ready: false,
  hasValue: false,
  saving: false,
  getMode: (): SendWhileRunning | undefined => DEFAULT_SEND_WHILE_RUNNING,
};
const checking = { ...initial, getMode: () => undefined };
const Setting = createContext<{
  mode: SendWhileRunning;
  ready: boolean;
  hasValue: boolean;
  saving: boolean;
  getMode(): SendWhileRunning | undefined;
  save?: (value: SendWhileRunning) => void;
}>(initial);

export function SendWhileRunningProvider({
  source,
  scopeKey,
  children,
}: {
  source?: Source;
  scopeKey?: string;
  children: ReactNode;
}) {
  const authority = useMemo(() => ({ source, scopeKey }), [source, scopeKey]);
  const [current, setCurrent] = useState<
    typeof initial & { authority: typeof authority; save(value: SendWhileRunning): void }
  >();
  useEffect(() => {
    const { source } = authority;
    if (!source) return;
    const scope = new AbortController();
    let read: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let saving = false;
    let mode = DEFAULT_SEND_WHILE_RUNNING;
    let ready = false;
    let hasValue = false;
    const observed = () => source.observed?.() !== false;
    const getMode = () =>
      ready && !saving && observed() && !scope.signal.aborted ? mode : undefined;
    const publish = () => setCurrent({ authority, mode, ready, hasValue, saving, save, getMode });
    const reload = async (signal: AbortSignal, attempt: number) => {
      if (signal.aborted) return;
      try {
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
        let { preference } = await source.sendWhileRunningPreference(undefined, timeout);
        timeout.throwIfAborted();
        const rendererPreference = preference === null && readRendererPreference();
        if (rendererPreference && !saving) {
          ({ preference } = await source.sendWhileRunningPreference(
            { preference: rendererPreference, ifUnset: true },
            scope.signal,
          ));
          if (signal.aborted) return;
        }
        if (preference !== null && !isSendWhileRunning(preference))
          throw new Error("Invalid follow-up preference response");
        mode = preference ?? DEFAULT_SEND_WHILE_RUNNING;
        ready = true;
        hasValue = true;
        publish();
      } catch {
        const delay = readRetryDelays[attempt];
        if (!signal.aborted && delay !== undefined)
          retry = setTimeout(() => void reload(signal, attempt + 1), delay);
      }
    };
    const refresh = () => {
      read?.abort();
      clearTimeout(retry);
      // Neither an unacknowledged save nor an interrupted notification stream can
      // certify the active mode. A new read starts only after both are settled.
      ready = false;
      publish();
      if (saving || !observed()) return;
      read = new AbortController();
      void reload(read.signal, 0);
    };
    const save = async (value: SendWhileRunning) => {
      const confirmed = getMode();
      if (confirmed === undefined || confirmed === value) return;
      saving = true;
      refresh();
      try {
        await source.sendWhileRunningPreference({ preference: value }, scope.signal);
      } catch {
        // The host may have committed before the response was lost. Read back either way.
      } finally {
        if (!scope.signal.aborted) {
          saving = false;
          refresh();
        }
      }
    };
    const onRefresh = () => {
      if (!scope.signal.aborted) refresh();
    };
    const unsubscribe = source.onSendWhileRunningChanged(onRefresh);
    window.addEventListener("focus", onRefresh);
    onRefresh();
    return () => {
      scope.abort();
      read?.abort();
      clearTimeout(retry);
      unsubscribe();
      window.removeEventListener("focus", onRefresh);
    };
  }, [authority]);
  const state = current?.authority === authority ? current : source ? checking : initial;
  return <Setting value={state}>{children}</Setting>;
}

export function useSendWhileRunningSetting() {
  return useContext(Setting);
}
