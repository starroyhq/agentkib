import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  ApiError,
  type Live,
  type SessionActionBody,
  type SessionSettings,
  type SessionSettingValues,
  type WebClient,
} from "@agentkib/web-client";

type ModelFields = { model?: string; effort?: string | null; serviceTierId?: string | null };
type RefusedField = "model" | "effort" | "settings";
type Draft = {
  fields: ModelFields;
  failed?: "refused" | "unknown";
  failedAtRevision?: number;
};

export function isComposerModelDraft(fields: object): boolean {
  const keys = Object.keys(fields).filter((key) => key !== "expectedSettingsScope");
  return (
    keys.some((key) => key === "model" || key === "effort") &&
    keys.every((key) => key === "model" || key === "effort" || key === "serviceTierId")
  );
}

export function nearestComposerEffort(
  effort: string | undefined,
  supported: readonly string[],
  recommended?: string,
) {
  if (effort && supported.includes(effort)) return effort;
  const scale = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
  const from = effort ? scale.indexOf(effort) : -1;
  if (from < 0) return recommended ?? supported[0];
  let nearest = recommended ?? supported[0];
  let distance = Infinity;
  for (const candidate of supported) {
    const position = scale.indexOf(candidate);
    if (position < 0 || Math.abs(position - from) >= distance) continue;
    nearest = candidate;
    distance = Math.abs(position - from);
  }
  return nearest;
}

type SettingsAck = {
  revision: number;
  settings: { model?: string; modelId?: string; effort?: string };
};
export function nextTurnSettingsAck(value: unknown): SettingsAck | undefined {
  if (
    typeof value !== "object" ||
    value === null ||
    !("appliesTo" in value) ||
    value.appliesTo !== "next-turn" ||
    !("revision" in value) ||
    typeof value.revision !== "number" ||
    !Number.isSafeInteger(value.revision) ||
    !("settings" in value) ||
    typeof value.settings !== "object" ||
    !value.settings ||
    Array.isArray(value.settings)
  )
    return;
  const settings = value.settings as Record<string, unknown>;
  if (
    [settings.model, settings.modelId, settings.effort].some(
      (item) => item != null && typeof item !== "string",
    )
  )
    return;
  return {
    revision: value.revision,
    settings: {
      model: typeof settings.model === "string" ? settings.model : undefined,
      modelId: typeof settings.modelId === "string" ? settings.modelId : undefined,
      effort: typeof settings.effort === "string" ? settings.effort : undefined,
    },
  };
}

export function draftModelSelection(base: SessionSettingValues | undefined, fields?: ModelFields) {
  if (!fields) return base;
  return {
    ...base,
    ...(fields.model !== undefined && { modelId: fields.model }),
    ...(fields.effort !== undefined && { effort: fields.effort ?? undefined }),
    ...(fields.serviceTierId !== undefined && { serviceTierId: fields.serviceTierId ?? undefined }),
  };
}

function useComposerModelDraft(
  scope: object,
  observed: SessionSettings | undefined,
  submit: (fields: ModelFields) => Promise<unknown>,
  accept: (receipt: SettingsAck, fields: ModelFields) => void,
) {
  const [shown, setShown] = useState<{
    scope: object;
    draft?: Draft;
    refusedField?: RefusedField;
  }>();
  const current = useRef<{
    scope: object;
    draft?: Draft;
    timer?: ReturnType<typeof setTimeout>;
    flight?: Promise<boolean>;
    ready?: boolean;
    flushRequested?: boolean;
  }>({ scope });
  const actions = useRef({ submit, accept });
  useLayoutEffect(() => {
    actions.current = { submit, accept };
  });
  useLayoutEffect(() => {
    const visit = { scope };
    current.current = visit;
    return () => {
      clearTimeout(current.current.timer);
      current.current = { scope: {} };
    };
  }, [scope]);

  useLayoutEffect(() => {
    const visit = current.current;
    const draft = visit.draft;
    if (
      draft?.failed !== "unknown" ||
      !observed?.available ||
      observed.applicationStatus === "unknown" ||
      observed.revision <= (draft.failedAtRevision ?? -1)
    )
      return;
    const settings = observed.selected ?? observed.current;
    const { model, effort, serviceTierId } = draft.fields;
    if (
      (model !== undefined && model !== settings.modelId) ||
      (effort !== undefined && (effort ?? undefined) !== settings.effort) ||
      (serviceTierId !== undefined && (serviceTierId ?? undefined) !== settings.serviceTierId)
    )
      return;
    visit.draft = undefined;
    setShown({ scope });
  }, [observed, scope]);

  function flush(retry = false, immediately = true): Promise<boolean> {
    const visit = current.current;
    visit.flushRequested ||= immediately;
    if (visit.flight) return visit.flight;
    if (!visit.draft) return Promise.resolve(true);
    const drain = async () => {
      while (current.current === visit && visit.draft && (visit.ready || visit.flushRequested)) {
        const draft = visit.draft;
        if (draft.failed && (draft.failed !== "refused" || !retry)) return false;
        retry = false;
        visit.ready = false;
        const baseline = observed?.revision;
        const result = await actions.current.submit(draft.fields);
        if (current.current !== visit) return false;
        const pending = visit.draft;
        const ack = nextTurnSettingsAck(result);
        if (ack) actions.current.accept(ack, draft.fields);
        if (result && !(result instanceof Error)) {
          const fields = { ...pending.fields };
          for (const key of ["model", "effort", "serviceTierId"] as const)
            if (fields[key] === draft.fields[key]) delete fields[key];
          visit.draft = Object.keys(fields).length ? { fields } : undefined;
        } else {
          const fields = { ...pending.fields };
          const refused = result instanceof ApiError && result.controlOutcome === "not-dispatched";
          const reason = refused ? (result.reason ?? result.code).replaceAll("_", "-") : undefined;
          if (reason === "unsupported-model" && fields.model === draft.fields.model)
            delete fields.model;
          if (reason === "unsupported-effort" && fields.effort === draft.fields.effort)
            delete fields.effort;
          visit.draft =
            refused && !Object.keys(fields).length
              ? undefined
              : { fields, failed: refused ? "refused" : "unknown", failedAtRevision: baseline };
          setShown({
            scope,
            draft: visit.draft,
            refusedField: refused
              ? reason === "unsupported-model"
                ? "model"
                : reason === "unsupported-effort"
                  ? "effort"
                  : "settings"
              : undefined,
          });
          return false;
        }
        setShown({ scope, draft: visit.draft });
      }
      return current.current === visit;
    };
    const flight = drain().finally(() => {
      visit.flight = undefined;
      visit.flushRequested = false;
    });
    visit.flight = flight;
    return flight;
  }

  function stage(fields: ModelFields) {
    const visit = current.current;
    const draft = {
      fields: { ...(visit.draft?.failed === "unknown" ? {} : visit.draft?.fields), ...fields },
    };
    visit.draft = draft;
    setShown({ scope, draft });
    clearTimeout(visit.timer);
    visit.ready = false;
    visit.timer = setTimeout(() => {
      if (current.current !== visit) return;
      visit.ready = true;
      void flush(false, false);
    }, 300);
  }

  return {
    stage,
    flush,
    refusedField: shown?.scope === scope ? shown.refusedField : undefined,
    flushPending: () => (current.current.draft || current.current.flight ? flush() : undefined),
    fields: shown?.scope === scope ? shown.draft?.fields : undefined,
    canRetry:
      shown?.scope === scope &&
      shown.draft?.failed === "refused" &&
      Object.keys(shown.draft.fields).length > 0,
  };
}

export function settingsRevisionForSend(
  receipt: { live: Live; revision: number; generation: number } | undefined,
  current: Live | undefined,
  generation: number,
) {
  if (!receipt || !current || receipt.generation !== generation) return;
  const previous = receipt.live;
  if (
    previous.sessionId === current.sessionId &&
    previous.runtimeBootId === current.runtimeBootId &&
    previous.executionMode === current.executionMode &&
    previous.execution?.owner === current.execution?.owner &&
    previous.connectionGeneration === current.connectionGeneration &&
    previous.status === current.status &&
    previous.turnId === current.turnId &&
    current.revision <= receipt.revision
  )
    return receipt.revision;
}

type SettingsSource = {
  scope: string;
  client: WebClient;
  execution: string;
  value: SessionSettings;
};
export function useSessionComposerModelDraft({
  client,
  historyScope,
  settingsExecutionScope,
  runtimeBootId,
  observed,
  ready,
  write,
  writeScope,
  readSettings,
  modelWriteInFlight,
  modelReceiptRevision,
  settingsReadVersion,
  setSettingsSource,
}: {
  client: WebClient;
  historyScope: string;
  settingsExecutionScope: string;
  runtimeBootId?: string;
  observed?: SessionSettings;
  ready: boolean;
  write: (fields: Partial<SessionActionBody>) => Promise<unknown>;
  writeScope?: SessionActionBody["expectedSettingsScope"];
  readSettings: () => Promise<void>;
  modelWriteInFlight: RefObject<boolean>;
  modelReceiptRevision: RefObject<number | undefined>;
  settingsReadVersion: RefObject<number>;
  setSettingsSource: Dispatch<SetStateAction<SettingsSource | undefined>>;
}) {
  const scope = useMemo(
    () => ({ client, historyScope, settingsExecutionScope, runtimeBootId }),
    [client, historyScope, settingsExecutionScope, runtimeBootId],
  );
  useLayoutEffect(() => {
    modelReceiptRevision.current = undefined;
  }, [scope, modelReceiptRevision]);
  return useComposerModelDraft(
    scope,
    observed,
    async (fields) => {
      if (!ready || !Object.keys(fields).length)
        return new ApiError(409, "session-state-unavailable", "not-dispatched");
      modelWriteInFlight.current = true;
      try {
        const result = await write(
          writeScope ? { ...fields, expectedSettingsScope: writeScope } : fields,
        );
        if (result && !(result instanceof Error) && !nextTurnSettingsAck(result))
          await readSettings();
        return result;
      } catch (error) {
        return error instanceof Error ? error : undefined;
      } finally {
        modelWriteInFlight.current = false;
      }
    },
    (ack, fields) => {
      modelReceiptRevision.current = ack.revision;
      settingsReadVersion.current++;
      setSettingsSource((previous) => {
        if (
          !previous ||
          previous.scope !== historyScope ||
          previous.client !== client ||
          previous.execution !== settingsExecutionScope ||
          previous.value.revision > ack.revision
        )
          return previous;
        const model = ack.settings.modelId ?? ack.settings.model;
        return {
          ...previous,
          value: {
            ...previous.value,
            revision: ack.revision,
            applicationStatus: "pending",
            selected: draftModelSelection(previous.value.selected, {
              model: fields.model === undefined ? undefined : model,
              effort: fields.effort === undefined ? undefined : (ack.settings.effort ?? null),
              serviceTierId: fields.serviceTierId,
            }),
          },
        };
      });
    },
  );
}

type CommittedSettings = { live: Live; revision: number; generation: number };
export function committedSettingsReceipt(
  committed: RefObject<CommittedSettings | undefined>,
  result: unknown,
  expected: number,
  live: Live,
  generation: number,
) {
  const ack = nextTurnSettingsAck(result);
  if (!ack || ack.revision <= expected) return false;
  committed.current = { live, revision: ack.revision, generation };
  return true;
}
