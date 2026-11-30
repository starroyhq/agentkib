import { useCallback, useMemo, useState } from "react";
import type { Access, SessionResource, WebClient } from "@agentkib/web-client";

export const resourceSelection = Symbol("draft resource selection");
type SelectedResource = SessionResource & { [resourceSelection]: symbol };

const emptySelection: SelectedResource[] = [];
export const emptyResourceDraft = {
  resources: emptySelection,
  setResources: (_items: SessionResource[]) => {},
};

export function useSessionResourceDraft(
  client: WebClient,
  access: Access | undefined,
  sessionId: string,
  workspaceId: string | undefined,
) {
  const bootId = access?.bootId;
  const deviceId = access?.device?.id;
  const permitted =
    access?.status === "approved" &&
    access.device?.accessMode === "full" &&
    access.device.advancedControl === true;
  const scope = useMemo(
    () =>
      permitted && deviceId && sessionId && workspaceId
        ? { client, bootId, deviceId, sessionId, workspaceId }
        : undefined,
    [permitted, client, bootId, deviceId, sessionId, workspaceId],
  );
  const [draft, setDraft] = useState(() => ({ scope, items: emptySelection }));
  // The controller owns this draft. A reader can disappear while the same
  // workspace and grant are still selected; a new grant can never see it.
  if (draft.scope !== scope) setDraft({ scope, items: emptySelection });

  const setResources = useCallback(
    (items: SessionResource[]) => {
      setDraft((previous) => {
        if (!scope || previous.scope !== scope) return previous;
        const existing = new Map(previous.items.map((item) => [item.id, item]));
        const next = items.map((item) => {
          const selected = existing.get(item.id);
          if (item === selected) return selected;
          // A directory read can refresh metadata without replacing a selection.
          return { ...item, [resourceSelection]: selected?.[resourceSelection] ?? Symbol() };
        });
        return { scope, items: next };
      });
    },
    [scope],
  );
  const settleResources = useCallback((submitted: readonly symbol[] | undefined) => {
    if (!submitted?.length) return;
    const sent = new Set(submitted);
    setDraft((previous) => {
      // Instance markers never cross an authority change or a new selection.
      const items = previous.items.filter((item) => !sent.has(item[resourceSelection]));
      return items.length === previous.items.length ? previous : { ...previous, items };
    });
  }, []);

  return {
    resources: draft.scope === scope ? draft.items : emptySelection,
    setResources,
    settleResources,
  };
}
