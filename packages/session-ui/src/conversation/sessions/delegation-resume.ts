import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ProjectAgentPanelClient } from "./project-agent-panel";
import { canResumeManualPause } from "./queue-pause-recovery";

type ResumeClient = Pick<ProjectAgentPanelClient, "projectAgent" | "manageProjectAgent">;

const inFlight = new WeakMap<ResumeClient, Set<string>>();

function provesManualPause(status: unknown, sessionId: string): boolean {
  if (!status || typeof status !== "object" || !("lead" in status)) return false;
  if ("capable" in status && status.capable === false) return false;
  const lead = status.lead;
  return (
    !!lead &&
    typeof lead === "object" &&
    "sessionId" in lead &&
    lead.sessionId === sessionId &&
    "paused" in lead &&
    lead.paused === true &&
    "reason" in lead &&
    lead.reason === "user-paused" &&
    !("recovering" in lead && lead.recovering === true)
  );
}

/**
 * Bind the click to the rendered manual pause and re-read the host before dispatch.
 * A change observed by the current UI or the preflight retires the rendered grant.
 */
export function useDelegationResume(
  client: ResumeClient,
  sessionId: string,
  scope: string | object,
  manualPause: Parameters<typeof canResumeManualPause>[0],
  allowed: boolean,
) {
  const mayResume = allowed && canResumeManualPause(manualPause);
  const grant = useMemo(
    () => ({ client, sessionId, scope, mayResume }),
    [client, sessionId, scope, mayResume],
  );
  const [retired, retire] = useState<typeof grant>();
  const canSubmit = mayResume && retired !== grant;
  const active = useRef<typeof grant | undefined>(undefined);
  useLayoutEffect(() => {
    active.current = canSubmit ? grant : undefined;
    return () => {
      active.current = undefined;
    };
  }, [grant, canSubmit]);

  async function resume() {
    const pending = inFlight.get(client) ?? new Set<string>();
    if (active.current !== grant || pending.has(sessionId))
      return { outcome: "superseded" } as const;
    inFlight.set(client, pending);
    pending.add(sessionId);
    try {
      const status = await client.projectAgent(sessionId);
      if (active.current !== grant) return { outcome: "superseded" } as const;
      if (!provesManualPause(status, sessionId)) {
        active.current = undefined;
        retire(grant);
        return { outcome: "changed", status } as const;
      }
      return {
        outcome: "submitted",
        status: await client.manageProjectAgent({ sessionId, operation: "resume" }),
      } as const;
    } finally {
      pending.delete(sessionId);
    }
  }
  return { canSubmit, resume };
}
