import type { DatabaseSync } from "node:sqlite";
import {
  captureAntigravityQuotaAuthority,
  type AntigravityQuotaAuthority,
  type AntigravityQuotaSendSource,
} from "./quota-terminal-ownership";
import {
  AcpControlNotWritten,
  acpDispatchOutcomeUnknown,
  commitAcpDispatch,
  type AcpDispatchGuard,
} from "../acp/prompt-dispatch";
import {
  combineEffectSources,
  withEffectPreparation,
  type EffectSourceCheck,
} from "../../managed/effect-permission";
import { finishManagedCommandWithAuthority } from "../../managed/transition-commit";
import {
  REMOTE_ERROR_CODES,
  antigravityPermissionRequiresFullAccess,
} from "@agentkib/runtime-protocol";
import { prepareAcpPrompt, type QueuedAcpDispatch } from "../../acp-prompt-attachments";
import { dispatchManagedCommand, replayManagedCommand } from "../../managed-ledger";
import {
  scheduledControlAuthority,
  scheduledQueueTerminalSource,
  type ScheduledQueueTerminalSource,
} from "../../sessions/control-claim-observation";
import { assertActivityAllows } from "../../session-activity";
import { sharedSlotLeaseMatches } from "../../sessions/shared-slot-leases";
import { assertAntigravityBeforeWrite, antigravityControlFailure } from "./dispatch-refusal";

function requireInteractiveMode(runner: { option(name: string): string | undefined }) {
  if (antigravityPermissionRequiresFullAccess(runner.option("mode")))
    throw new AcpUndispatchedError(REMOTE_ERROR_CODES.permissionDenied);
}
import { antigravityChoices, antigravityOptionChoices } from "./antigravity-config-options";
import { AcpUndispatchedError } from "./antigravity-acp";
import { observeFinalSendRoot } from "./d4-root-writer";
import { assertAntigravityControlAttachment, assertAntigravityIdleControl } from "./upgrade-work";
import { assertAntigravityShallowContinuation } from "./continuation-eligibility";
import { ANTIGRAVITY_ACP_DISABLED } from "./acp-enabled";
import { assertAntigravityShallowInput as assertShallowInput } from "../../sessions/antigravity-shallow-support";
import { currentRunner } from "./session-target";
import { claimAntigravityControl } from "./control-command";
import { settleAntigravityUpgradeRefusal } from "./upgrade-refusal";
import { validateAntigravitySettings } from "../../sessions/validate/antigravity";
import { projectAntigravitySettings } from "./session-options";
import {
  settleAntigravityControlRefusal,
  refuseAntigravityCompactingControl,
  refuseAntigravityControlPreflight,
} from "./control-command";
import * as observedHistory from "./observed-history";
import * as historyObserver from "./observed-history-observer";
import { traceAntigravityStoreCheck } from "./admission-trace";
import { sameTarget, type AntigravityRunnerRecord, type LookupTarget } from "./session-target";
import type { AntigravityDispatchStore } from "./dispatch-store";
import type { AntigravityAttachmentLifecycle } from "./attachment-lifecycle";
import type { AntigravitySessionSettings } from "./session-settings-store";
import type { AntigravityTargets } from "./session-target";
import type { AntigravityBindingDeletion } from "./binding-deletion";
import type { AntigravitySessionHost, AntigravityControl } from "./session-host";
import { assertAntigravityQuotaAllowsSend } from "./usage-limit-state";

export type ControlAttachment = {
  target: LookupTarget;
  expectedRevision: number;
  scopedSettings: boolean;
  authorize?: () => void;
  opened?: AntigravityRunnerRecord;
};
export type ControlExecutorContext = {
  checkWritable: (fresh: boolean, shared?: boolean) => Promise<void>;
  host: AntigravitySessionHost;
  acpEnabled: boolean;
  supportTier: string | undefined;
  attachments: AntigravityAttachmentLifecycle;
  deletion: AntigravityBindingDeletion;
  dispatchStore: AntigravityDispatchStore;
  settings: AntigravitySessionSettings;
  targets: AntigravityTargets;
  runner: (
    sessionId: string,
    operation: AntigravityControl["operation"],
    attachment?: ControlAttachment,
  ) => Promise<AntigravityRunnerRecord>;
};

export async function prepareControl(
  context: ControlExecutorContext,
  request: AntigravityControl,
  authorize?: () => void,
) {
  if (!context.acpEnabled) throw new Error(ANTIGRAVITY_ACP_DISABLED);
  if (request.effort === null || request.serviceTier === null)
    throw new Error("unsupported-setting-clear");
  if (!request.experimentalEnabled || request.runtimeBootId !== context.host.runtimeBootId)
    throw new Error("stale-or-disabled-control");
  assertShallowInput(context.supportTier, request.operation, request.input);
  if (request.operation === "send") await context.targets.waitForIdleReplay(request.sessionId);
  const writesIdleSession = request.operation === "send" || request.operation === "settings";
  const target =
    request.operation === "send"
      ? await context.targets.lookup(request.sessionId, false, "send")
      : await context.targets.lookup(request.sessionId, true);
  context.host.sessions.antigravityControlExecutable();
  const cached = context.attachments.get(request.sessionId);
  const runner = currentRunner(cached, target);
  const before = runner?.snapshot();
  const assertQuota = () => {
    if (request.operation !== "send") return;
    if (runner?.snapshot().usageLimitPending === true)
      throw new AcpUndispatchedError("control-outcome-unconfirmed");
    assertAntigravityQuotaAllowsSend(
      context.host.dataDir,
      request.sessionId,
      target,
      target.attachmentVersion?.cliDatabaseIdentity ?? cached?.idleCliVersion.cliDatabaseIdentity,
    );
  };
  assertQuota();
  const settings = request.operation === "settings";
  const scopedSettings = settings && request.expectedSettingsScope !== undefined;
  if (scopedSettings && (!runner || cached?.settingsScope !== request.expectedSettingsScope))
    throw new Error("stale-or-disabled-control");
  if (
    scopedSettings && runner
      ? !runner.acceptsSettingsRevision(request.expectedRevision)
      : (before?.revision ?? context.attachments.inactiveRevision(request.sessionId, cached)) !==
        request.expectedRevision
  )
    throw new Error("stale-or-disabled-control");
  if (writesIdleSession)
    assertAntigravityControlAttachment(context.host, request, target, !!runner);
  if (context.supportTier === "shallow" && request.operation === "send" && runner)
    assertAntigravityShallowContinuation(context.host, request, cached!, () =>
      context.dispatchStore.version(target.nativeId, false, target.binding, "reattach-check"),
    );
  if (!before && !writesIdleSession) throw new Error("session-not-running");
  if (
    !before &&
    request.operation === "send" &&
    typeof request.text !== "string" &&
    !request.input?.length
  )
    throw new Error("missing-text");
  const attachment: ControlAttachment = {
    target,
    expectedRevision: request.expectedRevision,
    scopedSettings,
    authorize: () => {
      assertQuota();
      authorize?.();
    },
  };
  const record = writesIdleSession
    ? await context.runner(request.sessionId, request.operation, attachment)
    : cached!;
  const live = record.runner.snapshot();
  const opened =
    writesIdleSession &&
    (!settings || !before) &&
    attachment.opened === record &&
    live.status === "idle";
  if (
    !sameTarget(target, record) ||
    context.attachments.get(request.sessionId) !== record ||
    (scopedSettings && request.expectedSettingsScope !== record.settingsScope) ||
    typeof live.revision !== "number" ||
    (!opened &&
      (scopedSettings
        ? !record.runner.acceptsSettingsRevision(request.expectedRevision)
        : request.expectedRevision !== live.revision))
  )
    throw new Error("stale-or-disabled-control");
  return { record, live, opened, revision: live.revision };
}
export async function executeControl(
  context: ControlExecutorContext,
  request: AntigravityControl,
  fingerprint: string,
  beforeNativeDispatch: AcpDispatchGuard | undefined,
  restrictNativePolicy: boolean,
  queued?: QueuedAcpDispatch,
  source?: AntigravityQuotaSendSource,
) {
  const runtimeBootId = context.host.runtimeBootId;
  const started = performance.now();
  const replay = replayManagedCommand(context.host.dataDir, request.requestId, fingerprint);
  if (replay) return replay;
  let prepared;
  try {
    prepared = await prepareControl(context, request, () => {
      queued?.verify(request.input ?? []);
      (scheduledControlAuthority(request.requestId) ?? beforeNativeDispatch)?.();
    });
  } catch (error) {
    const settled = settleAntigravityUpgradeRefusal(
      context.host,
      request,
      fingerprint,
      runtimeBootId,
      error,
    );
    if (settled) return settled;
    return refuseAntigravityControlPreflight(context.host, request, error, started);
  }
  const { record, live, opened, revision } = prepared;
  const blocked = refuseAntigravityCompactingControl(context.host, request, live);
  if (blocked) return blocked;
  const { previous, identity } = claimAntigravityControl(
    context.host,
    request,
    fingerprint,
    record,
  );
  if (previous) return previous;
  let finishReport!: (accepted: boolean) => void;
  const sendAccepted = new Promise<boolean>((resolve) => {
    finishReport = resolve;
  });
  const controlSource =
    request.operation === "send" || request.operation === "approve" || request.operation === "stop"
      ? beforeNativeDispatch?.effectSource
      : undefined;
  let dispatched = false;
  let settingsReadbackFailed = false;
  const writeRevision = () => {
    const now = record.runner.snapshot();
    const settings = request.operation === "settings";
    if (
      context.attachments.get(request.sessionId) !== record ||
      !record.runner.connected ||
      typeof now.revision !== "number" ||
      (opened &&
        (record.controlStarted ||
          now.status !== "idle" ||
          (settings && !record.runner.acceptsSettingsRevision(revision)))) ||
      (settings &&
        !opened &&
        (request.expectedSettingsScope !== undefined
          ? !record.runner.acceptsSettingsRevision(request.expectedRevision)
          : request.expectedRevision !== now.revision))
    )
      throw new AcpUndispatchedError("stale-or-disabled-control");
    record.controlStarted = true;
    return opened || settings ? now.revision : revision;
  };
  const verifyDispatchTarget = (database?: DatabaseSync) => {
    if (!context.acpEnabled) throw new Error("session-unavailable");
    if (context.deletion.active(request.sessionId)) throw new Error("session-busy");
    if (context.attachments.get(request.sessionId) !== record)
      throw new Error("stale-or-disabled-control");
    if (request.operation === "send" || request.operation === "settings" || record.binding) {
      context.targets.verifyBinding(request.sessionId, record, "dispatch-check", database);
      if (database && record.binding?.storageScope === "shared-slot") {
        const lease = record.runner.sharedLease;
        if (!lease || !sharedSlotLeaseMatches(database, lease))
          throw new AcpUndispatchedError("session-unavailable");
      }
      if (record.launchRevision !== context.host.launchRevision?.())
        throw new AcpUndispatchedError("stale-or-disabled-control");
      if (record.binding) {
        const current = context.dispatchStore.version(
          record.nativeId,
          false,
          record.binding,
          "dispatch-check",
          false,
          database,
        );
        if (current.cliDatabaseIdentity !== record.idleCliVersion.cliDatabaseIdentity) {
          traceAntigravityStoreCheck(record.idleCliVersion, current, "dispatch-check");
          throw new AcpUndispatchedError("session-open-elsewhere");
        }
      }
    }
  };
  const verifyTargetAuthority = (database?: DatabaseSync) => {
    verifyDispatchTarget(database);
    if (request.operation === "send")
      assertAntigravityQuotaAllowsSend(
        context.host.dataDir,
        request.sessionId,
        record,
        record.idleCliVersion.cliDatabaseIdentity,
        database,
      );
    if (request.operation === "send" || request.operation === "settings")
      context.settings.saved(record.nativeId);
  };
  const beforeDispatch = (
    verifySource?: (database?: DatabaseSync) => void,
    originalControl = false,
    target?: EffectSourceCheck,
  ) => {
    const verifyClaimAndSource = (database?: DatabaseSync) => {
      if (!originalControl)
        assertAntigravityIdleControl(
          context.host,
          request.sessionId,
          record.binding,
          identity,
          database,
        );
      verifySource?.(database);
    };
    assertActivityAllows(record.runner.snapshot(), request.operation);
    assertAntigravityBeforeWrite(() => {
      verifyTargetAuthority();
      queued?.verify(request.input ?? []);
      beforeNativeDispatch?.();
      verifyClaimAndSource();
    });
    record.controlStarted = true;
    if (!dispatched) {
      // The writer slot can block while another connection changes the evidence.
      // Read the current authority on the connection that will advance the claim.
      const verifyAuthority = (database: DatabaseSync) =>
        assertAntigravityBeforeWrite(() => {
          assertActivityAllows(record.runner.snapshot(), request.operation);
          verifyTargetAuthority(database);
          verifyClaimAndSource(database);
        });
      commitAcpDispatch(
        (check) =>
          dispatchManagedCommand(context.host.dataDir, request.requestId, check, verifyAuthority),
        combineEffectSources(controlSource, target),
      );
    }
    dispatched = true;
    observeFinalSendRoot(context.host, context.host.runtimeBootId, request, record);
  };
  try {
    if (request.operation === "send") {
      if (restrictNativePolicy) requireInteractiveMode(record.runner);
      const { version, verify } = await context.dispatchStore.admitPrompt(
        record.nativeId,
        false,
        record.binding,
      );
      traceAntigravityStoreCheck(record.idleCliVersion, version, "dispatch-check");
      if (
        record.idleCliVersion.cli !== version.cli ||
        record.idleCliVersion.cliDatabaseIdentity !== version.cliDatabaseIdentity
      )
        throw new AcpUndispatchedError("session-open-elsewhere");
      const retirement = record.runner.retirementRefusal(revision, () =>
        assertAntigravityBeforeWrite(() => {
          verifyDispatchTarget();
          assertAntigravityQuotaAllowsSend(
            context.host.dataDir,
            request.sessionId,
            record,
            record.idleCliVersion.cliDatabaseIdentity,
          );
          beforeNativeDispatch?.();
        }),
      );
      if (retirement) throw retirement;
      const prepare = prepareAcpPrompt(context.host, request, queued);
      const prompt = request.input?.length
        ? await prepare(record.runner.client["compatibility"]?.promptAttachments)
        : request.text;
      if (prompt === undefined) throw new Error("missing-text");
      const laneId = observedHistory.currentAssignmentLaneId(
        context.host.dataDir,
        request.sessionId,
      );
      observedHistory.configureInput(
        record.runner,
        context.host.dataDir,
        request.sessionId,
        laneId,
      );
      let queueTerminal: ScheduledQueueTerminalSource | undefined;
      let quotaAuthority: AntigravityQuotaAuthority | undefined;
      const verifyQuotaSource = () =>
        context.attachments.get(request.sessionId) === record &&
        context.host.launchRevision?.() === record.launchRevision &&
        context.host.store.sessions.get(request.sessionId)?.workspace_id === record.workspaceId &&
        context.dispatchStore.quotaSourceCurrent(record, version.cliDatabaseIdentity);
      const terminal = historyObserver.antigravityPromptTerminalHandler(
        context.host.dataDir,
        identity,
        record,
        context.host.runtimeBootId,
        verifyQuotaSource,
        () => queueTerminal,
        () => quotaAuthority,
      );
      await record.runner.send(
        prompt,
        writeRevision(),
        () => {
          if (restrictNativePolicy) requireInteractiveMode(record.runner);
          beforeDispatch(verify);
          queueTerminal = scheduledQueueTerminalSource(request.requestId);
          if (record.binding?.storageScope === "shared-slot")
            quotaAuthority = captureAntigravityQuotaAuthority(
              context.host.dataDir,
              { ...identity, workspaceId: record.workspaceId },
              source,
              verifyQuotaSource,
              queueTerminal,
            );
          context.dispatchStore.observePromptSource(request.requestId, record);
        },
        {
          requestId: request.requestId,
          accepted: sendAccepted,
          queued,
          quotaReportCurrent: (database) =>
            quotaAuthority?.kind === "worker" && quotaAuthority.current(database),
          onNativeTerminal: (event) => {
            const recorded = terminal(event);
            if (recorded && quotaAuthority?.kind === "worker")
              record.quotaWorkerAuthority = quotaAuthority;
            return recorded;
          },
          onNativeUserMessage: historyObserver.antigravityNativeMessageHandler(
            context.host.dataDir,
            request.sessionId,
            request.requestId,
          ),
        },
        // Recheck the committed dispatch's physical source before handoff samples its clock.
        combineEffectSources(
          controlSource,
          record.binding?.storageScope === "shared-slot"
            ? withEffectPreparation(() => verify())
            : undefined,
        ),
      );
      void context.dispatchStore.observeDispatch(record);
    } else if (request.operation === "stop") {
      if (typeof request.turnId !== "string") throw new Error("missing-turn");
      await record.runner.stop(
        request.turnId,
        request.expectedRevision,
        (original, target) => beforeDispatch(undefined, original, target),
        controlSource,
      );
    } else if (request.operation === "approve") {
      if (
        request.approvalId === undefined ||
        typeof request.turnId !== "string" ||
        typeof request.decision !== "string"
      )
        throw new Error("missing-approval-decision");
      await context.checkWritable(true, record.binding?.storageScope === "shared-slot");
      await record.runner.approve(
        String(request.approvalId),
        request.turnId,
        request.decision,
        request.expectedRevision,
        (original, target) => beforeDispatch(undefined, original, target),
        controlSource,
      );
    } else if (request.operation === "settings") {
      const { version, verify } = await context.dispatchStore.admitPrompt(
        record.nativeId,
        false,
        record.binding,
      );
      if (record.idleCliVersion.cliDatabaseIdentity !== version.cliDatabaseIdentity)
        throw new AcpUndispatchedError("session-open-elsewhere");
      if (record.idleCliVersion.cli !== version.cli) record.reloadBeforeNextTurn = true;
      const revision = writeRevision();
      if (request.expectedSettingsScope !== undefined) {
        if (!context.acpEnabled) throw new AcpUndispatchedError(ANTIGRAVITY_ACP_DISABLED);
        validateAntigravitySettings(
          { ...request, expectedRevision: revision },
          projectAntigravitySettings(record.runner),
          () => {
            if (restrictNativePolicy)
              throw new AcpUndispatchedError(REMOTE_ERROR_CODES.permissionDenied);
          },
        );
      } else if (
        request.permissionMode &&
        !antigravityChoices(record.runner.configOptions).permissionModes.some(
          ({ id }) => id === request.permissionMode,
        )
      )
        throw new Error(REMOTE_ERROR_CODES.unsupportedPermissionMode);
      const changes = {
        ...(typeof request.model === "string" ? { model: request.model } : {}),
        ...(typeof request.effort === "string" ? { thought_level: request.effort } : {}),
        ...(typeof request.permissionMode === "string" ? { mode: request.permissionMode } : {}),
      };
      try {
        await record.runner.setOptions(
          changes,
          revision,
          (id, value) => {
            const summary = context.host.store.sessions.get(request.sessionId);
            const nativeRef = context.host.store.sessions.nativeRefHint(request.sessionId);
            if (
              summary?.workspace_id !== record.workspaceId ||
              (nativeRef && nativeRef !== record.nativeId)
            )
              throw new AcpUndispatchedError("stale-or-disabled-control");
            if (
              id === "mode" &&
              restrictNativePolicy &&
              antigravityPermissionRequiresFullAccess(value)
            )
              throw new AcpUndispatchedError(REMOTE_ERROR_CODES.permissionDenied);
            if (
              request.expectedSettingsScope !== undefined &&
              !antigravityOptionChoices(record.runner.configOptions, id).some(
                (option) => option.id === value,
              )
            )
              throw new AcpUndispatchedError(
                id === "mode"
                  ? REMOTE_ERROR_CODES.unsupportedPermissionMode
                  : id === "model"
                    ? REMOTE_ERROR_CODES.unsupportedModel
                    : REMOTE_ERROR_CODES.unsupportedEffort,
              );
            beforeDispatch(verify);
          },
          opened || request.expectedSettingsScope !== undefined,
        );
      } catch (error) {
        if (
          dispatched &&
          error instanceof AcpUndispatchedError &&
          !(error instanceof AcpControlNotWritten)
        ) {
          settingsReadbackFailed = true;
          record.runner.close(() => {
            beforeNativeDispatch?.();
            verifyDispatchTarget();
            context.dispatchStore.verifyAttachmentSource(
              record.nativeId,
              record.binding,
              version,
              "attached",
            );
          });
        }
        throw error;
      }
      if (context.dispatchStore.canRememberSettings(record.nativeId, record.binding, version)) {
        context.settings.save(record.nativeId, record.runner.confirmedSettings);
        context.dispatchStore.rememberIdleVersion(record);
      } else record.reloadBeforeNextTurn = true;
    } else {
      throw new Error("control-unavailable");
    }
    const result = {
      accepted: true,
      completed: request.operation === "settings",
      ...(request.operation === "settings"
        ? { completionObserved: true, controlOutcome: "accepted", appliesTo: "next-turn" }
        : {}),
      sessionId: request.sessionId,
      requestId: request.requestId,
      runtimeBootId,
    };
    finishManagedCommandWithAuthority(context.host.dataDir, result, runtimeBootId);
    finishReport(true);
    return result;
  } catch (error) {
    finishReport(false);
    const outcomeUnknown = acpDispatchOutcomeUnknown(
      error,
      dispatched,
      record.runner.snapshot().status === "outcome-unknown",
    );
    const result = {
      accepted: false,
      completed: false,
      sessionId: request.sessionId,
      controlOutcome: outcomeUnknown ? "unknown" : "not-dispatched",
      ...antigravityControlFailure(error, request.operation, !outcomeUnknown, started),
      requestId: request.requestId,
      runtimeBootId,
    };
    if (!outcomeUnknown) {
      return (
        settleAntigravityControlRefusal(
          context.host.dataDir,
          identity,
          result,
          dispatched ? "dispatched" : "prepared",
        ) ?? {
          accepted: false,
          completed: false,
          sessionId: request.sessionId,
          requestId: request.requestId,
          runtimeBootId,
          controlOutcome: "unknown",
          reason: "control-outcome-unconfirmed",
        }
      );
    }
    if (settingsReadbackFailed)
      settleAntigravityControlRefusal(context.host.dataDir, identity, result, "dispatched");
    return result;
  }
}
