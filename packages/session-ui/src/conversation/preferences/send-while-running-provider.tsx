import {
  DEFAULT_SEND_WHILE_RUNNING,
  isSendWhileRunning,
  type SendWhileRunning,
  type SendWhileRunningWrite,
} from "@agentkib/web-client";
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

const RENDERER_KEY = "agentkib.send-while-running";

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
};

const initial = { mode: DEFAULT_SEND_WHILE_RUNNING, ready: false, saving: false };
const Setting = createContext<{
  mode: SendWhileRunning;
  ready: boolean;
  saving: boolean;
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
    let readId = 0;
    let saving = false;
    let mode = DEFAULT_SEND_WHILE_RUNNING;
    let ready = false;
    const publish = () => setCurrent({ authority, mode, ready, saving, save });
    const reload = async () => {
      const id = ++readId;
      try {
        let { preference } = await source.sendWhileRunningPreference(undefined, scope.signal);
        if (scope.signal.aborted || id !== readId) return;
        const rendererPreference = preference === null && readRendererPreference();
        if (rendererPreference && !saving) {
          ({ preference } = await source.sendWhileRunningPreference(
            { preference: rendererPreference, ifUnset: true },
            scope.signal,
          ));
          if (scope.signal.aborted || id !== readId) return;
        }
        mode = isSendWhileRunning(preference) ? preference : DEFAULT_SEND_WHILE_RUNNING;
        ready = true;
        publish();
      } catch {
        // Preserve the last confirmed host value until a fresh read succeeds.
      }
    };
    const save = async (value: SendWhileRunning) => {
      if (!ready || saving || scope.signal.aborted || mode === value) return;
      saving = true;
      publish();
      try {
        await source.sendWhileRunningPreference({ preference: value }, scope.signal);
      } catch {
        // The host may have committed before the response was lost. Read back either way.
      } finally {
        if (!scope.signal.aborted) {
          await reload();
          if (scope.signal.aborted) return;
          saving = false;
          publish();
        }
      }
    };
    const unsubscribe = source.onSendWhileRunningChanged(() => void reload());
    const focus = () => void reload();
    window.addEventListener("focus", focus);
    void reload();
    return () => {
      scope.abort();
      unsubscribe();
      window.removeEventListener("focus", focus);
    };
  }, [authority]);
  const state = current?.authority === authority ? current : initial;
  return <Setting value={state}>{children}</Setting>;
}

export function useSendWhileRunningSetting() {
  return useContext(Setting);
}

export function useSendWhileRunning(): SendWhileRunning {
  return useSendWhileRunningSetting().mode;
}
