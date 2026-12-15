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
  REMOTE_ERROR_CODES,
  type Access,
  type ControlReceipt,
  type Live,
  type ManagedAgent,
  type SessionActionBody,
  type SessionSettings,
  type SessionSettingValues,
  type WebClient,
} from "@agentkib/web-client";
import { sameModelSendState } from "./agents/session-turn-controls";
import { verifySettingsWrite } from "./session-control-receipts";
import { settingsTurnLocked } from "./session-settings-access";
import { sessionTurnStatus } from "./session-turn-status";
import { forgetPending, rememberPending } from "./conversation/sessions/pending-controls";

type ModelFields = { model?: string; effort?: string | null; serviceTierId?: string | null };
type RefusedField = "model" | "effort" | "settings" | "conflict";
type DraftEvidence = { revision: number; selection: SessionSettingValues };
type Draft = {
  fields: ModelFields;
  evidence?: DraftEvidence | null;
  failed?: "refused" | "unknown";
  failedAtRevision?: number;
  refusedFields?: ModelFields;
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

type DraftScope = { client: WebClient; sessionId: string; key: string };
type ModelSettlement = { status: "accepted" | "not-dispatched"; reason?: string };
export type DraftWrite = {
  detached: boolean;
  revision?: number;
  boundRevision?: number;
  readRevision?: boolean;
  settled?: (result: ModelSettlement) => void;
};
const modelReceipts = new WeakMap<WebClient, Map<string, NonNullable<DraftWrite["settled"]>>>();
export function trackModelDraftReceipt(client: WebClient, requestId: string, mode?: DraftWrite) {
  if (!mode?.settled) return;
  let receipts = modelReceipts.get(client);
  if (!receipts) modelReceipts.set(client, (receipts = new Map()));
  receipts.set(requestId, mode.settled);
  if (receipts.size > 128) receipts.delete(receipts.keys().next().value!);
}
export function settleModelDraftReceipt(
  client: WebClient,
  requestId: string,
  result?: ControlReceipt,
) {
  const receipts = modelReceipts.get(client);
  const deliver = receipts?.get(requestId);
  receipts?.delete(requestId);
  if (result?.found && result.status !== "unknown") {
    const ack = "ack" in result ? result.ack : undefined;
    deliver?.({ status: result.status, reason: ack?.reason ?? ack?.error });
  }
}
type DraftNotice = { draft?: Draft; refusedField?: RefusedField };
type DraftVisit = {
  scope: DraftScope;
  draft?: Draft;
  actions: DraftActions;
  revision?: number;
  acknowledged?: DraftEvidence;
  readRevision?: boolean;
  detached?: boolean;
  timer?: ReturnType<typeof setTimeout>;
  flight?: Promise<boolean>;
  ready?: boolean;
  flushRequested?: boolean;
};
type DraftActions = {
  observed?: SessionSettings;
  bindRevision: boolean;
  submit: (fields: ModelFields, mode: DraftWrite) => Promise<unknown>;
  accept: (receipt: SettingsAck, fields: ModelFields) => void;
  refresh: () => Promise<void>;
};

function draftEvidence({ actions, acknowledged }: DraftVisit): DraftEvidence | undefined {
  const observed = actions.observed;
  if (!observed) return acknowledged;
  const selection = projectedSendSettings(observed);
  if (!selection) return;
  return observed.revision < (acknowledged?.revision ?? -1)
    ? acknowledged
    : { revision: observed.revision, selection };
}

function canApplyDraft(draft: Draft, evidence: DraftEvidence | undefined) {
  if (draft.evidence === undefined) return true;
  if (!draft.evidence || !evidence || evidence.revision < draft.evidence.revision) return false;
  const before = draft.evidence.selection;
  const now = evidence.selection;
  const fields = draft.refusedFields ?? draft.fields;
  return (
    before.modelId === now.modelId &&
    (fields.effort === undefined || before.effort === now.effort) &&
    (fields.serviceTierId === undefined || before.serviceTierId === now.serviceTierId)
  );
}

function acknowledgedModelFields(ack: SettingsAck, fields: ModelFields): ModelFields {
  return {
    model: fields.model === undefined ? undefined : (ack.settings.modelId ?? ack.settings.model),
    effort: fields.effort === undefined ? undefined : (ack.settings.effort ?? null),
    serviceTierId: fields.serviceTierId,
  };
}

function settingsEvidenceConflict(reason: string | undefined) {
  return (
    reason === REMOTE_ERROR_CODES.staleState ||
    reason === REMOTE_ERROR_CODES.staleClaudeRevision ||
    reason === REMOTE_ERROR_CODES.settingsChanged
  );
}

const savedNotices = new WeakMap<WebClient, Map<string, DraftNotice>>();
const closeModelDrafts = new Set<() => Promise<boolean>>();
const detachedWrites = new Set<Promise<boolean>>();
function trackClosingWrite(flight: Promise<boolean>) {
  detachedWrites.add(flight);
  void flight.finally(() => detachedWrites.delete(flight));
}

export async function flushComposerModelDrafts() {
  await Promise.allSettled([...detachedWrites, ...[...closeModelDrafts].map((flush) => flush())]);
}

function useComposerModelDraft(scope: DraftScope, actions: DraftActions) {
  const { observed } = actions;
  const [shown, setShown] = useState<DraftNotice & { scope: DraftScope }>();
  const current = useRef<DraftVisit>({ scope, actions });
  const renderedScope = useRef(scope);
  renderedScope.current = scope;
  useLayoutEffect(() => {
    const visit: DraftVisit = { scope, actions };
    current.current = visit;
    const saved = savedNotices.get(scope.client)?.get(scope.key);
    if (saved) {
      visit.draft = saved.draft;
      setShown({ scope, ...saved });
    }
    const close = () => flush(visit);
    const hide = () => {
      if (document.visibilityState === "hidden") void close();
    };
    const pageHide = () => {
      visit.detached = true;
      void close();
    };
    closeModelDrafts.add(close);
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", pageHide);
    return () => {
      closeModelDrafts.delete(close);
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", pageHide);
      clearTimeout(visit.timer);
      // A replacement authority for the same session must never inherit old draft writes.
      if (renderedScope.current !== scope && renderedScope.current.sessionId === scope.sessionId)
        return;
      visit.detached = true;
      if (visit.draft && !visit.draft.failed) trackClosingWrite(close());
    };
  }, [scope]);
  useLayoutEffect(() => {
    current.current.actions = actions;
  });

  function publish(visit: DraftVisit, notice: DraftNotice) {
    const notices = savedNotices.get(scope.client) ?? new Map<string, DraftNotice>();
    savedNotices.set(scope.client, notices);
    if (notice.draft?.failed || notice.refusedField) notices.set(scope.key, notice);
    else notices.delete(scope.key);
    if (!visit.detached && current.current === visit) setShown({ scope: visit.scope, ...notice });
  }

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
    publish(visit, {});
  }, [observed, scope, shown?.draft]);

  function flush(visit = current.current, retry = false, immediately = true): Promise<boolean> {
    visit.flushRequested ||= immediately;
    if (visit.flight) return visit.flight;
    if (!visit.draft) return Promise.resolve(true);
    const refuseConflict = async (target = visit) => {
      target.draft = undefined;
      publish(target, { refusedField: "conflict" });
      if (!target.detached) await target.actions.refresh();
      return false;
    };
    const drain = async () => {
      while (
        (visit.detached || current.current === visit) &&
        visit.draft &&
        (visit.ready || visit.flushRequested)
      ) {
        const draft = visit.draft;
        if (draft.failed && (draft.failed !== "refused" || !retry)) return false;
        retry = false;
        visit.ready = false;
        const baseline = visit.actions.observed?.revision;
        const submitted = draft.refusedFields ?? draft.fields;
        const evidence = draftEvidence(visit);
        if (!canApplyDraft(draft, evidence)) return refuseConflict();
        let settlement: ModelSettlement | undefined;
        let unconfirmed: Draft | undefined;
        let result = await visit.actions.submit(submitted, {
          detached: visit.detached === true,
          revision: visit.revision,
          boundRevision: draft.evidence ? evidence?.revision : undefined,
          readRevision: draft.evidence ? false : visit.readRevision,
          settled: (receipt) => {
            settlement = receipt;
            if (!unconfirmed) return;
            const selected = current.current;
            const target = selected.draft === unconfirmed ? selected : visit;
            if (
              target.draft !== unconfirmed ||
              savedNotices.get(scope.client)?.get(scope.key)?.draft !== unconfirmed
            )
              return;
            if (
              unconfirmed.evidence &&
              receipt.status === "not-dispatched" &&
              settingsEvidenceConflict(receipt.reason)
            ) {
              void refuseConflict(target);
              return;
            }
            target.draft =
              receipt.status === "accepted"
                ? undefined
                : { ...unconfirmed, failed: "refused", refusedFields: submitted };
            publish(target, {
              draft: target.draft,
              refusedField: target.draft ? "settings" : undefined,
            });
          },
        });
        if (!result || (result instanceof ApiError && result.controlOutcome !== "not-dispatched")) {
          if (settlement?.status === "accepted") result = true;
          else if (settlement?.status === "not-dispatched")
            result = new ApiError(
              409,
              settlement.reason ?? "session-state-unavailable",
              "not-dispatched",
            );
        }
        if (!visit.detached && current.current !== visit) return false;
        const pending = visit.draft;
        const ack = nextTurnSettingsAck(result);
        if (result && !(result instanceof Error)) {
          visit.revision = ack?.revision;
          visit.readRevision = !ack;
          if (ack && evidence) {
            visit.acknowledged = {
              revision: ack.revision,
              selection: {
                ...draftModelSelection(evidence.selection, acknowledgedModelFields(ack, submitted)),
              },
            };
          }
          if (ack && !visit.detached) visit.actions.accept(ack, submitted);
          const fields = { ...pending.fields };
          for (const key of ["model", "effort", "serviceTierId"] as const)
            if (fields[key] === draft.fields[key]) delete fields[key];
          visit.draft = Object.keys(fields).length
            ? {
                fields,
                evidence:
                  pending.evidence &&
                  (ack ? (visit.acknowledged ?? pending.evidence) : pending.evidence),
              }
            : undefined;
        } else {
          const fields = { ...pending.fields };
          const refusal =
            result instanceof ApiError && result.controlOutcome === "not-dispatched"
              ? result
              : undefined;
          const refused = !!refusal;
          if (visit.detached && refused && pending !== draft) {
            for (const key of ["model", "effort", "serviceTierId"] as const)
              if (fields[key] === draft.fields[key]) delete fields[key];
            if (Object.keys(fields).length) {
              visit.draft = { fields, evidence: pending.evidence };
              continue;
            }
          }
          const reason = refusal && (refusal.reason ?? refusal.code).replaceAll("_", "-");
          if (
            draft.evidence &&
            settingsEvidenceConflict(refusal && (refusal.reason ?? refusal.code))
          )
            return refuseConflict();
          if (reason === "unsupported-model" && fields.model === draft.fields.model)
            delete fields.model;
          if (reason === "unsupported-effort" && fields.effort === draft.fields.effort)
            delete fields.effort;
          visit.draft = {
            evidence: pending.evidence,
            fields,
            failed: refused ? "refused" : "unknown",
            failedAtRevision: baseline,
            ...(refused && { refusedFields: { ...submitted, ...pending.fields } }),
          };
          if (!refused) unconfirmed = visit.draft;
          publish(visit, {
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
        publish(visit, { draft: visit.draft });
      }
      return !visit.detached && current.current === visit;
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
      evidence:
        visit.draft?.evidence !== undefined
          ? visit.draft.evidence
          : visit.actions.bindRevision
            ? (draftEvidence(visit) ?? null)
            : undefined,
      fields: { ...(visit.draft?.failed === "unknown" ? {} : visit.draft?.fields), ...fields },
    };
    visit.draft = draft;
    publish(visit, { draft });
    clearTimeout(visit.timer);
    visit.ready = false;
    visit.timer = setTimeout(() => {
      if (current.current !== visit) return;
      visit.ready = true;
      void flush(visit, false, false);
    }, 300);
  }

  function flushPending() {
    const visit = current.current;
    if ((!visit.draft && !visit.flight) || visit.draft?.failed === "unknown") return;
    return (async () => {
      if (visit.draft?.failed !== "refused" && (await flush(visit))) return true;
      if (current.current !== visit || visit.detached) return false;
      if (!visit.draft) return false;
      if (visit.draft?.failed === "refused") await flush(visit, true);
      return (
        current.current === visit &&
        !visit.detached &&
        (!visit.draft || visit.draft.failed === "unknown")
      );
    })();
  }

  const shownDraft = shown?.scope === scope ? shown.draft : undefined;
  return {
    stage,
    flush: (retry?: boolean) => flush(current.current, retry),
    refusedField: shown?.scope === scope ? shown.refusedField : undefined,
    flushPending,
    fields: shownDraft && Object.keys(shownDraft.fields).length ? shownDraft.fields : undefined,
    canRetry: shownDraft?.failed === "refused",
  };
}

export function settingsRevisionForSend(
  receipt: { live: Live; revision: number; generation: number } | undefined,
  current: Live | undefined,
  generation: number,
) {
  if (
    receipt &&
    current &&
    receipt.generation === generation &&
    sameModelSendState(receipt.live, current) &&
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
  sessionId,
  historyScope,
  settingsExecutionScope,
  runtime: { bootId: runtimeBootId, turnActive },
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
  sessionId: string;
  historyScope: string;
  settingsExecutionScope: string;
  runtime: { bootId?: string; turnActive: boolean };
  observed?: SessionSettings;
  ready: boolean;
  write: (fields: Partial<SessionActionBody>, mode?: DraftWrite) => Promise<unknown>;
  writeScope?: SessionActionBody["expectedSettingsScope"];
  readSettings: () => Promise<void>;
  modelWriteInFlight: RefObject<boolean>;
  modelReceiptRevision: RefObject<number | undefined>;
  settingsReadVersion: RefObject<number>;
  setSettingsSource: Dispatch<SetStateAction<SettingsSource | undefined>>;
}) {
  const scope = useMemo(
    () => ({
      client,
      sessionId,
      key: JSON.stringify([historyScope, settingsExecutionScope, runtimeBootId]),
    }),
    [client, sessionId, historyScope, settingsExecutionScope, runtimeBootId],
  );
  useLayoutEffect(() => {
    modelReceiptRevision.current = undefined;
  }, [scope, modelReceiptRevision]);
  return useComposerModelDraft(scope, {
    observed,
    bindRevision: turnActive,
    refresh: readSettings,
    submit: async (fields, mode) => {
      if (!ready || !Object.keys(fields).length)
        return new ApiError(409, "session-state-unavailable", "not-dispatched");
      modelWriteInFlight.current = true;
      try {
        const result = await write(
          writeScope ? { ...fields, expectedSettingsScope: writeScope } : fields,
          mode,
        );
        if (!mode.detached && result && !(result instanceof Error) && !nextTurnSettingsAck(result))
          await readSettings();
        return result;
      } catch (error) {
        return error instanceof Error ? error : undefined;
      } finally {
        modelWriteInFlight.current = false;
      }
    },
    accept: (ack, fields) => {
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
        return {
          ...previous,
          value: {
            ...previous.value,
            revision: ack.revision,
            applicationStatus: "pending",
            selected: draftModelSelection(
              { ...previous.value.current, ...previous.value.selected },
              acknowledgedModelFields(ack, fields),
            ),
          },
        };
      });
    },
  });
}

export function verifySettingsReadback(
  desktop: boolean,
  runtimeBootId: string | undefined,
  expectedRevision: number,
  liveValue: RefObject<Live | undefined>,
) {
  return (state: Live) =>
    (runtimeBootId === undefined || state.runtimeBootId === runtimeBootId) &&
    (state.status === "outcome-unknown" ||
      (typeof state.revision === "number" &&
        state.revision >=
          Math.max(desktop ? 0 : expectedRevision, liveValue.current?.revision ?? 0)));
}

export type CommittedSettings = {
  live: Live;
  revision: number;
  generation: number;
  fields?: Pick<SessionActionBody, "model" | "effort" | "serviceTierId">;
};
export function committedSettingsReceipt(
  committed: RefObject<CommittedSettings | undefined>,
  result: unknown,
  written: CommittedSettings,
) {
  const ack = nextTurnSettingsAck(result);
  if (!ack || ack.revision <= written.revision) return false;
  const fields = written.fields;
  committed.current = {
    ...written,
    revision: ack.revision,
    fields: {
      ...(fields?.model !== undefined && {
        model: ack.settings.model ?? ack.settings.modelId ?? fields.model,
      }),
      ...(fields?.effort !== undefined && { effort: ack.settings.effort ?? fields.effort }),
      ...(fields?.serviceTierId !== undefined && { serviceTierId: fields.serviceTierId }),
    },
  };
  return true;
}

export function rememberModelSettingsRead(
  committed: RefObject<CommittedSettings | undefined>,
  written: CommittedSettings | undefined,
  latest: Live | undefined,
) {
  if (written && latest && sameModelSendState(written.live, latest))
    committed.current = { ...written, revision: latest.revision };
}

function projectedSendSettings(settings: SessionSettings | undefined) {
  if (!settings?.available || settings.applicationStatus === "unknown") return;
  const current = { ...settings.current, ...settings.selected };
  // Staged Claude settings carry the original selector as model.
  const selected = settings.selected as (SessionSettingValues & { model?: string }) | undefined;
  return {
    modelId: selected?.model ?? current.modelId,
    effort: current.effort,
    serviceTierId: current.serviceTierId,
    permissionMode: current.permissionMode,
    policyId: current.policyId,
    mode: current.mode,
  };
}

export function sameRetrySendSettings(previous: Live, current: Live) {
  return (
    previous.model === current.model &&
    previous.permission?.mode === current.permission?.mode &&
    previous.settings?.writeScope === current.settings?.writeScope &&
    previous.settings?.applicationStatus !== "unknown" &&
    current.settings?.applicationStatus !== "unknown" &&
    JSON.stringify(projectedSendSettings(previous.settings)) ===
      JSON.stringify(projectedSendSettings(current.settings))
  );
}

export function matchingSendSettings(
  clicked: Live,
  latest: Live,
  receipt: CommittedSettings | undefined,
  generation: number,
  waitedForSettings: boolean,
) {
  if (
    clicked.settings?.writeScope &&
    latest.settings?.writeScope &&
    clicked.settings.writeScope !== latest.settings.writeScope
  )
    return false;
  const committed =
    receipt?.generation === generation &&
    sameModelSendState(clicked, receipt.live) &&
    (waitedForSettings || clicked.revision <= receipt.revision)
      ? receipt
      : undefined;
  // An older projection does not override a later next-turn acknowledgement.
  if (committed && latest.revision < committed.revision) return true;
  const before = projectedSendSettings(clicked.settings);
  const after = projectedSendSettings(latest.settings);
  if (!after) return true;
  const fields = committed?.fields;
  const expected = {
    ...before,
    ...(fields?.model !== undefined && { modelId: fields.model }),
    ...(fields?.effort !== undefined && { effort: fields.effort ?? undefined }),
    ...(fields?.serviceTierId !== undefined && {
      serviceTierId: fields.serviceTierId ?? undefined,
    }),
  };
  return (Object.keys(after) as (keyof typeof after)[]).every(
    (key) =>
      expected[key] === undefined || after[key] === undefined || expected[key] === after[key],
  );
}

export async function writeDetachedModelDraft({
  client,
  scope,
  access,
  live,
  agent,
  fields,
  revision,
  boundRevision,
  readRevision,
  stillAuthorized,
  desktop,
}: {
  client: WebClient;
  scope?: string;
  access?: Access;
  live?: Live;
  agent?: ManagedAgent | null;
  fields: Partial<SessionActionBody>;
  revision?: number;
  boundRevision?: number;
  readRevision?: boolean;
  stillAuthorized: () => boolean;
  desktop: boolean;
}) {
  if (!scope || !access?.bootId || !live || !agent || !stillAuthorized())
    throw new ApiError(409, "session-state-unavailable", "not-dispatched");
  const { sessionId, runtimeBootId } = live;
  const requestId = crypto.randomUUID();
  const updated = readRevision ? await client.live(sessionId) : undefined;
  if (
    updated &&
    (!stillAuthorized() ||
      settingsRevisionForSend({ live, revision: updated.revision, generation: 0 }, updated, 0) ===
        undefined)
  )
    throw new ApiError(409, "session-state-unavailable", "not-dispatched");
  const target = updated ?? live;
  if (sessionTurnStatus(sessionId, target)) {
    const [capabilities, settings] = await Promise.all([
      client.sessionCapabilities(sessionId, agent).catch(() => undefined),
      client.sessionSettings(sessionId, agent).catch(() => undefined),
    ]);
    if (
      !stillAuthorized() ||
      settingsTurnLocked("settings", fields, target, capabilities, settings) ||
      (!updated && revision !== undefined && revision !== target.revision)
    )
      throw new ApiError(409, "session-state-unavailable", "not-dispatched");
  }
  const expectedRevision = boundRevision ?? updated?.revision ?? revision ?? live.revision;
  const body = { ...fields, sessionId, bootId: access.bootId, expectedRevision, requestId };
  try {
    rememberPending(scope, {
      sessionId,
      requestId,
      expectedRevision,
      kind: "settings",
      runtimeBootId,
    });
  } catch {
    throw new ApiError(409, "pending_storage_unavailable", "not-dispatched");
  }
  const outcome = await verifySettingsWrite({
    client,
    action: "settings",
    body,
    runtimeBootId,
    perform: (body) => client.sessionAction("settings", body, agent),
    stillCurrent: stillAuthorized,
    allowReceiptWithoutRuntime: desktop,
  });
  if (outcome.status !== "unknown") forgetPending(scope, requestId);
  if (outcome.status !== "accepted") throw outcome.error;
  return outcome.result;
}
