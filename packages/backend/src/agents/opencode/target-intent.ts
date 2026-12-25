import type {
  OpenCodeImportAction,
  OpenCodeImportAuthorityRegistry,
  OpenCodeImportScope,
} from "../../sessions/opencode-import-authority";
import { OpenCodeBindingError } from "./binding-errors";
import {
  decodeOpenCodeImportPlan,
  hashOpenCodeImportBytes,
  OPEN_CODE_IMPORT_PLAN_MAX_BYTES,
  type OpenCodeImportReference,
} from "./import-records-schema";
import { checkedOpenCodeTargetIds, type OpenCodeTargetIds } from "./target-ids";
import type { OpenCodeTargetClaim } from "./target-provider";

declare const preparedIntent: unique symbol;

export type OpenCodeTargetIntent = Readonly<{
  [preparedIntent]: true;
  claim: OpenCodeTargetClaim;
  ids: OpenCodeTargetIds;
  payload: string;
}>;

type ApprovedTarget = Readonly<{
  bytes: Uint8Array;
  reference: OpenCodeImportReference;
  registry: OpenCodeImportAuthorityRegistry;
  readScope: () => OpenCodeImportScope;
  action?: OpenCodeImportAction;
}>;

export interface ApprovedOpenCodeTarget {
  readonly intent: OpenCodeTargetIntent;
  assertCurrent(): void;
  withCurrent<Result>(effect: () => Result & { readonly then?: never }): Result;
}

// The lookup is by instance, so spreading, deserializing or reconstructing a view never copies approval.
const approvedTargets = new WeakMap<OpenCodeTargetIntent, ApprovedOpenCodeTarget>();

export function readApprovedOpenCodeTarget(
  intent: OpenCodeTargetIntent,
): ApprovedOpenCodeTarget | undefined {
  return approvedTargets.get(intent);
}

type ProjectedPayload = {
  info: { id: string };
  messages: { info: { id: string }; parts: { id: string }[] }[];
};

function previewRequired(): never {
  throw new OpenCodeBindingError("preview-required");
}

/** Assemble one existing target from approved bytes and the owner’s current registration read. */
export function prepareOpenCodeTargetIntent({
  bytes,
  reference,
  registry,
  readScope,
  action = "import",
}: ApprovedTarget): OpenCodeTargetIntent {
  function readCurrentScope(): OpenCodeImportScope {
    try {
      const scope = { ...readScope() };
      return Object.freeze({
        ...scope,
        roots: Object.freeze([...scope.roots]),
        actions: Object.freeze([...scope.actions]),
      });
    } catch {
      return previewRequired();
    }
  }

  const { archiveWorkspaceId, operationId, expectedPlanHash } = reference;
  const scope = readCurrentScope();
  const authority = registry.read(scope);

  if (
    !expectedPlanHash ||
    !bytes.byteLength ||
    bytes.byteLength > OPEN_CODE_IMPORT_PLAN_MAX_BYTES ||
    scope.continuity !== "current" ||
    scope.archiveWorkspaceId !== archiveWorkspaceId ||
    !authority ||
    !scope.actions.includes(action) ||
    !scope.realmId ||
    !scope.providerEpoch
  ) {
    previewRequired();
  }
  let decoded;
  try {
    // Decode and hash a single, owned byte snapshot, including for shared byte inputs.
    decoded = decodeOpenCodeImportPlan(Buffer.from(bytes), {
      archiveWorkspaceId,
      operationId,
      expectedPlanHash,
    });
  } catch {
    previewRequired();
  }
  const { plan, planHash } = decoded;
  const { generation, binding, payload } = plan;
  if (
    plan.workspace !== scope.project ||
    binding.rules !== scope.rules ||
    generation.registered_id !== authority.registeredId ||
    generation.scope_epoch !== authority.scopeEpoch ||
    generation.scope_digest !== authority.scopeDigest
  ) {
    previewRequired();
  }
  const { parent, file } = binding.database;
  if (!file || binding.evidence.physical !== scope.physicalTargetDigest) {
    throw new OpenCodeBindingError("physical-target-unverified");
  }
  // The strict plan decoder established that payload is the exact trusted 1.x text projection.
  const { info, messages } = JSON.parse(payload) as ProjectedPayload;
  const ids = checkedOpenCodeTargetIds({
    session: info.id,
    messages: messages.map(({ info }) => info.id),
    parts: messages.flatMap(({ parts }) => parts.map(({ id }) => id)),
  });
  const claim = Object.freeze({
    realmId: scope.realmId,
    providerEpoch: scope.providerEpoch,
    database: Object.freeze({ parent: Object.freeze(parent), file: Object.freeze(file) }),
    authority: Object.freeze({
      registeredId: authority.registeredId,
      targetKind: authority.targetKind,
      scopeEpoch: authority.scopeEpoch,
      scopeDigest: authority.scopeDigest,
    }),
    action,
    operationId,
    planHash,
    payloadHash: hashOpenCodeImportBytes(payload),
    bindingFingerprint: binding.fingerprint,
  } satisfies OpenCodeTargetClaim);
  const intent = Object.freeze({ claim, ids, payload }) as OpenCodeTargetIntent;
  approvedTargets.set(
    intent,
    Object.freeze({
      intent,
      assertCurrent() {
        const currentScope = readCurrentScope();
        const current = registry.read(currentScope);
        if (
          !currentScope.actions.includes(action) ||
          !current ||
          current.scopeEpoch !== authority.scopeEpoch ||
          current.scopeDigest !== authority.scopeDigest
        )
          previewRequired();
      },
      withCurrent<Result>(effect: () => Result & { readonly then?: never }): Result {
        return registry.withCurrentAuthorization(authority, action, readCurrentScope, effect);
      },
    }),
  );
  return intent;
}
