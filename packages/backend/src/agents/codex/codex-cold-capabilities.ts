import type { SessionReaders } from "../../session-readers";
import { observeCodexDeleteTarget } from "./codex-delete-protection";
import {
  HostReadRefusal,
  REMOTE_CAPABILITIES,
  REMOTE_ERROR_CODES,
} from "@agentkib/runtime-protocol";
import {
  captureReadDeliveryDirectories,
  setReadDeliverySourceKind,
} from "../../sessions/read-delivery-observation";
import {
  assertReadDeliveryDirectory,
  observeReadDeliveryDirectory,
  sameReadDeliveryDirectory,
} from "../../sessions/read-delivery-source";
import { managedSessionHasUnknownCommands, readManagedRecord } from "../../managed-ledger";
import type { BackendStore } from "../../store";
import {
  codexPhysicalHome,
  codexQueueHome,
  codexQueueLocation,
  indexedCodexQueueSource,
  type QueueDirectoryChecks,
} from "./codex-queue-read-binding";
import { assertResidentQueueBinding } from "./codex-native-queue-control";
import { managedRecordInWorkspace, type ManagedRecord } from "./managed-records";
import { assertOwnerWaitBinding, type CodexOwnerWait } from "./owner-wait";

const coldOperations = [
  "send",
  "stop",
  "approve",
  "answer",
  "resume",
  "steer",
  "queue-list",
  "queue-add",
  "queue-update",
  "queue-delete",
  "queue-reorder",
  "queue-start",
  "rename",
  "archive",
  "unarchive",
  "fork",
  "settings",
  "settings-state",
  "goal",
  "goal-set",
  "goal-pause",
  "goal-resume",
  "goal-clear",
  "usage-limit-cancel",
  "usage-limit-continue",
  "resources",
  "attachments",
  "worktree-create",
  "branch-switch",
  "usage",
  "terminals-clean",
];

type Features = Record<string, { available: boolean; reason?: string }>;

export function coldCodexFeatures(reason: string): Features {
  return Object.fromEntries(
    coldOperations.map((operation) => [operation, { available: false, reason }]),
  );
}

type QueueHost = { dataDir: string; store: BackendStore };

type QueueConnection = Parameters<typeof assertResidentQueueBinding>[0] & {
  session: { connected: boolean };
  retiring?: boolean;
  retirementFailed?: boolean;
};

type CapabilityConnection = QueueConnection & {
  queueVerified?: boolean | null;
  state: QueueConnection["state"] & {
    capabilityObservation(): unknown;
  };
};

export function codexQueueCapabilityRunnerFacts(
  runner: CapabilityConnection | undefined,
  observedRunner: CapabilityConnection | undefined,
): string {
  return JSON.stringify([
    runner === observedRunner,
    runner?.session.connected,
    runner?.homeIdentity,
    runner?.state.nativeId,
    runner?.nativeDirectory,
    runner?.retiring,
    runner?.retirementFailed,
    runner?.queueVerified === false,
    runner?.state.capabilityObservation(),
  ]);
}

type QueueObservation<T> =
  | { value: T; refusal?: never }
  | { value?: never; refusal: HostReadRefusal };
type CodexQueueObservation = QueueObservation<ReturnType<typeof codexQueueLocation>>;

function sessionUnavailable() {
  return new HostReadRefusal(REMOTE_ERROR_CODES.sessionUnavailable, "ineligible");
}

function runnerRetirementRefusal(runner: QueueConnection | undefined): HostReadRefusal | undefined {
  if (!runner?.retiring) return;
  return new HostReadRefusal(
    runner.retirementFailed
      ? REMOTE_ERROR_CODES.controlOutcomeUnconfirmed
      : REMOTE_ERROR_CODES.sessionRetiring,
  );
}

function captureQueueSource<T>(read: () => T): QueueObservation<T> {
  try {
    return { value: read() };
  } catch (error) {
    // A capability can withdraw its offer if there is no proof. Never publish exception text.
    return { refusal: error instanceof HostReadRefusal ? error : sessionUnavailable() };
  }
}

function projectQueueObservation<T>(
  before: QueueObservation<T>,
  after: QueueObservation<T>,
  assertSame: (original: T, current: T) => void,
): HostReadRefusal | undefined {
  if (before.refusal) {
    if (
      after.refusal?.refusal.code !== before.refusal.refusal.code ||
      after.refusal.refusal.category !== before.refusal.refusal.category
    )
      throw sessionUnavailable();
    return before.refusal;
  }
  if (after.refusal) throw after.refusal;
  assertSame(before.value, after.value);
}

function assertSameQueueLocation(
  before: NonNullable<CodexQueueObservation["value"]>,
  after: NonNullable<CodexQueueObservation["value"]>,
): void {
  if (
    before.homeIdentity !== after.homeIdentity ||
    codexPhysicalHome(before.homeEntry) !== before.homeIdentity
  )
    throw new HostReadRefusal(REMOTE_ERROR_CODES.codexHomeChanged);
  if (before.key !== after.key)
    throw new HostReadRefusal(REMOTE_ERROR_CODES.codexSessionDirectoryUnverified, "ineligible");
  assertReadDeliveryDirectory(before.execution);
}

function indexedCodexCapabilityTarget(store: BackendStore, source: ManagedRecord): boolean {
  const facts = store.sessions.queueReadFacts(source.id);
  if (facts === undefined) return false;
  if (facts) {
    return (
      facts.visible &&
      facts.agent === "codex" &&
      !facts.sidechain &&
      facts.workspaceId === source.workspace_id &&
      facts.archived === source.archived
    );
  }
  const indexed = store.sessions.get(source.id);
  return (
    indexed?.agent === "codex" &&
    !indexed.sidechain &&
    indexed.workspace_id === source.workspace_id &&
    indexed.archived === source.archived
  );
}

function assertSameQueueTarget(
  host: QueueHost,
  source: ManagedRecord,
  persisted: boolean,
): ManagedRecord {
  if (!persisted) {
    if (
      readManagedRecord(host.dataDir, source.id, "no-wait") ||
      !indexedCodexCapabilityTarget(host.store, source)
    )
      throw sessionUnavailable();
    return source;
  }
  const latest = managedRecordInWorkspace(host.dataDir, host.store, source.id);
  if (
    !latest ||
    latest.native_id !== source.native_id ||
    latest.workspace_id !== source.workspace_id ||
    latest.archived !== source.archived
  )
    throw sessionUnavailable();
  if (latest.released !== source.released) {
    if (managedSessionHasUnknownCommands(host.dataDir, source.id))
      throw new HostReadRefusal(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
    if (latest.released) throw new HostReadRefusal(REMOTE_ERROR_CODES.sessionReleased, "released");
    throw sessionUnavailable();
  }
  return latest;
}

export function captureIndexedCodexWait(
  waiting: ReturnType<CodexOwnerWait["read"]>,
  checks: QueueDirectoryChecks,
) {
  if (!waiting || waiting.worker) return;
  return captureQueueSource(() => {
    const source = codexQueueHome(waiting, checks);
    captureReadDeliveryDirectories(source.directory);
    return { requestId: waiting.request.requestId, ...source };
  });
}

type PersonalWait = NonNullable<ReturnType<CodexOwnerWait["read"]>>;

function observePersonalCodexWait(
  host: QueueHost,
  source: ManagedRecord,
  waiting: PersonalWait | undefined,
  persisted: boolean,
  checks: QueueDirectoryChecks,
  before: CodexQueueObservation,
  indexedWait: ReturnType<typeof captureIndexedCodexWait>,
): QueueObservation<PersonalWait> | undefined {
  if (!waiting || waiting.worker) return;
  return captureQueueSource(() => {
    const latest = assertSameQueueTarget(host, source, persisted);
    if (!persisted && indexedWait?.refusal) throw indexedWait.refusal;
    if (before.refusal) throw before.refusal;
    if (
      !persisted &&
      (!indexedCodexQueueSource(host.store, source.id) ||
        indexedWait?.value?.requestId !== waiting.request.requestId ||
        indexedWait.value.homeIdentity !== before.value.homeIdentity)
    )
      throw sessionUnavailable();
    assertOwnerWaitBinding(waiting, source, checks.assertHome);
    if (persisted) assertOwnerWaitBinding(waiting, latest, checks.assertHome);
    return waiting;
  });
}

export function captureCodexQueueCapabilities(
  host: QueueHost & { sessions: SessionReaders },
  source: ManagedRecord,
  checks: QueueDirectoryChecks,
  {
    indexedWait,
    persisted = true,
    runner,
  }: {
    indexedWait?: ReturnType<typeof captureIndexedCodexWait>;
    persisted?: boolean;
    runner?: QueueConnection;
  } = {},
) {
  observeCodexDeleteTarget(host, source, persisted);
  const before = captureQueueSource(() => codexQueueLocation(host, source, checks, true));
  if (
    before.refusal &&
    ["revoked", "denied", "workspace-mismatch"].includes(before.refusal.refusal.category)
  )
    throw before.refusal;
  const resident = runner?.session.connected ? runner : undefined;
  const initialRetirement = runnerRetirementRefusal(runner);
  const initialLocation = before.value;
  const residentDirectory =
    resident && initialLocation
      ? captureQueueSource(() =>
          assertResidentQueueBinding(resident, initialLocation, source.native_id ?? null),
        )
      : undefined;
  if (residentDirectory?.value) captureReadDeliveryDirectories(residentDirectory.value);
  else {
    const nativeEntry = resident?.nativeDirectory?.entry;
    if (residentDirectory?.refusal && nativeEntry) {
      // Negative capabilities still depend on the original directory observation.
      const directory = captureQueueSource(() =>
        observeReadDeliveryDirectory("native-directory", nativeEntry),
      );
      if (directory.value) captureReadDeliveryDirectories(directory.value);
    }
  }

  return {
    ownerWait: (waiting: ReturnType<CodexOwnerWait["read"]>) =>
      observePersonalCodexWait(host, source, waiting, persisted, checks, before, indexedWait),
    deliveryRefusal: (
      current: QueueConnection | undefined,
      wait?: QueueObservation<PersonalWait>,
    ) => {
      const latest = assertSameQueueTarget(host, source, persisted);
      if (indexedWait?.value) assertReadDeliveryDirectory(indexedWait.value.directory);
      const after = captureQueueSource(() => codexQueueLocation(host, latest, checks));
      const locationRefusal = projectQueueObservation(before, after, assertSameQueueLocation);
      const retirement = runnerRetirementRefusal(current);
      if (retirement?.refusal.code !== initialRetirement?.refusal.code)
        throw retirement ?? sessionUnavailable();
      if (current !== runner || (resident && !resident.session.connected)) {
        if (managedSessionHasUnknownCommands(host.dataDir, source.id))
          throw new HostReadRefusal(REMOTE_ERROR_CODES.controlOutcomeUnconfirmed);
        throw sessionUnavailable();
      }
      const finalLocation = after.value;
      const residentRefusal =
        resident && residentDirectory && finalLocation
          ? projectQueueObservation(
              residentDirectory,
              captureQueueSource(() =>
                assertResidentQueueBinding(resident, finalLocation, latest.native_id ?? null),
              ),
              (original, now) => {
                if (original.entry !== now.entry || !sameReadDeliveryDirectory(original, now))
                  throw new HostReadRefusal(
                    REMOTE_ERROR_CODES.codexSessionDirectoryUnverified,
                    "ineligible",
                  );
              },
            )
          : undefined;
      const stateRefusal = latest.archived
        ? new HostReadRefusal("session-archived", "ineligible")
        : (retirement ??
          (persisted && latest.released && !wait?.value
            ? new HostReadRefusal(REMOTE_ERROR_CODES.sessionReleased, "released")
            : undefined));
      const refusal = locationRefusal ?? residentRefusal ?? wait?.refusal ?? stateRefusal;
      setReadDeliverySourceKind(
        refusal ? "limited-capabilities" : resident ? "native" : "registered",
      );
      return refusal;
    },
  };
}

const queueDependentCapabilities = [
  "queue",
  "queue-list",
  "queue-add",
  "queue-update",
  "queue-delete",
  "queue-reorder",
  "queue-start",
  "queue-pause",
  "queue-resume",
  "queue-steer",
  REMOTE_CAPABILITIES.session.stopPausesQueue,
];

export function restrictCodexQueueFeatures(
  features: Record<string, unknown>,
  refusal: HostReadRefusal,
  sendDependsOnWaiting = false,
): void {
  const unavailable = { available: false, reason: refusal.refusal.code };
  for (const operation of queueDependentCapabilities)
    if (operation in features) features[operation] = unavailable;
  if (sendDependsOnWaiting) features.send = unavailable;
}

const unavailableFollowerOperations = [
  "answer",
  "resume",
  "steer",
  "queue-list",
  "queue-add",
  "queue-update",
  "queue-delete",
  "queue-reorder",
  "queue-start",
  "archive",
  "unarchive",
  "goal-set",
  "goal-pause",
  "goal-resume",
  "goal-clear",
  "worktree-create",
  "branch-switch",
  "terminals-clean",
  "compact",
];

export function followerUnavailableFeatures() {
  return unavailableFollowerOperations.map(
    (operation) =>
      [operation, { available: false, reason: "follower-operation-unverified" }] as const,
  );
}
