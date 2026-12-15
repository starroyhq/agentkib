import { retryBusyRead } from "./session-read-retry";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  isLiveSessionAgent,
  managedAgentOf,
  type ConversationSessionSummary,
  type Access,
  type SessionCapabilities,
  type Live,
  type WebClient,
} from "@agentkib/web-client";

export function projectedExecutionMode(projection?: { executionMode?: string }) {
  return projection?.executionMode;
}

/** A settings read must use the Provider of the selected session, even across a route change. */
export function settingsAgentForCurrentSession(
  session: ConversationSessionSummary | undefined,
  sessionId: string,
) {
  return session?.id === sessionId ? managedAgentOf(session.agent) : undefined;
}

export function capabilityAccessBinding(access: Access | undefined) {
  return JSON.stringify([
    access?.status,
    access?.bootId,
    access?.protocolVersion,
    access?.experimentalEnabled,
    access?.device?.id,
    access?.device?.accessMode,
    access?.device?.send,
    access?.device?.approve,
    access?.device?.manage,
    access?.device?.files,
    access?.device?.attachments,
    access?.device?.advancedControl,
    access?.device?.organize,
    access?.device?.settings,
    access?.device?.extendedApproval,
  ]);
}

/** Retained presentation never substitutes for the current read before a control. */
export function useSessionCapabilities({
  client,
  selected,
  agent,
  workspaceId,
  access,
  live,
  epoch,
  revisionBound,
}: {
  client: WebClient;
  selected: string;
  agent: string | undefined;
  workspaceId?: string | null;
  access: Access | undefined;
  live: Live | undefined;
  epoch: number;
  revisionBound?: boolean;
}) {
  const owner = live?.sessionId === selected ? live.execution?.owner : undefined;
  const identity =
    selected && access?.status === "approved" && isLiveSessionAgent(agent)
      ? JSON.stringify([
          selected,
          agent,
          workspaceId,
          capabilityAccessBinding(access),
          access.accountLogin?.accountId,
          access.accountLogin?.bound,
          live?.sessionId === selected,
          live?.runtimeBootId,
          live?.executionMode,
          live?.connectionGeneration,
          owner,
        ])
      : "";
  const mode = live?.sessionId === selected ? live.executionMode : undefined;
  const runtime = live?.sessionId === selected ? live.runtimeBootId : undefined;
  const query = JSON.stringify([
    epoch,
    revisionBound ? live?.revision : undefined,
    live?.status,
    live?.reason,
    live?.sendEnabled,
    live?.stopEnabled,
    live?.approvals.some((item) => item.supported),
    live?.questions?.some((item) => item.supported),
  ]);
  const [visit, setVisit] = useState({ identity, client, query, bindingId: 0, readId: 0 });
  const bindingChanged = visit.identity !== identity || visit.client !== client;
  const readChanged = bindingChanged || visit.query !== query;
  const bindingId = visit.bindingId + Number(bindingChanged);
  const readId = visit.readId + Number(readChanged);
  // Returning to an earlier state starts a new read even when its query is identical.
  if (readChanged) setVisit({ identity, client, query, bindingId, readId });
  const binding = identity ? JSON.stringify([identity, bindingId]) : "";
  const key = JSON.stringify([binding, readId]);
  const scope = useRef({ binding, key });
  useLayoutEffect(() => {
    scope.current = { binding, key };
  }, [binding, key]);
  const [settled, setSettled] = useState<{
    binding: string;
    key: string;
    value?: SessionCapabilities;
  }>();
  const request = useRef<
    | { key: string; abort: AbortController; promise: Promise<SessionCapabilities | undefined> }
    | undefined
  >(undefined);
  const verifyCapabilities = useCallback(() => {
    if (scope.current.key !== key || !binding || !isLiveSessionAgent(agent))
      return Promise.resolve(undefined);
    if (request.current?.key === key && !request.current.abort.signal.aborted)
      return request.current.promise;
    request.current?.abort.abort();
    const abort = new AbortController();
    const promise = retryBusyRead(
      () => client.sessionCapabilities(selected, agent, abort.signal),
      abort.signal,
    )
      .then(
        (value) => {
          if (abort.signal.aborted || scope.current.key !== key) return;
          if (
            value.sessionId !== selected ||
            !value.features ||
            (mode && value.executionMode && mode !== value.executionMode) ||
            (runtime && value.runtimeBootId && runtime !== value.runtimeBootId) ||
            (owner !== undefined && value.execution && owner !== value.execution.owner)
          ) {
            setSettled({ binding, key });
            return;
          }
          setSettled({ binding, key, value });
          return value;
        },
        () => {
          if (!abort.signal.aborted && scope.current.key === key) setSettled({ binding, key });
          return undefined;
        },
      )
      .finally(() => {
        // Share only an in-flight read. An older aborted read can settle after
        // a replacement with the same key, so release only this physical read.
        if (request.current?.abort === abort) request.current = undefined;
      });
    request.current = { key, abort, promise };
    return promise;
  }, [agent, binding, client, key, mode, owner, runtime, selected]);
  useEffect(() => {
    void verifyCapabilities();
    return () => {
      if (request.current?.key === key) request.current.abort.abort();
    };
  }, [key, verifyCapabilities]);
  const clearCapabilities = useCallback(() => {
    request.current?.abort.abort();
    request.current = undefined;
    setSettled(undefined);
  }, []);
  const capabilities = settled?.binding === binding ? settled.value : undefined;
  return {
    capabilityScope: binding,
    capabilityView: {
      capabilities,
      capabilitiesLoading: !!binding && settled?.binding !== binding,
    },
    verifiedCapabilities: settled?.key === key ? capabilities : undefined,
    verifyCapabilities,
    clearCapabilities,
  };
}
