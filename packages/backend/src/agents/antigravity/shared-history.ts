import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import path from "node:path";
import { userHome } from "../../mcp-config-read";
import { canonicalize, lexicalPathIdentity } from "../../paths";
import { finishDocument, readEventDocument } from "../../session-document-providers";
import type { SessionHistoryContext } from "../../sessions/history-provider";
import { managedBindingHostId } from "../../sessions/managed-bindings";
import type { AntigravityBindingCatalog } from "./binding-catalog";
import { AcpUndispatchedError } from "./antigravity-acp";
import { AntigravityPaging } from "./antigravity-paging";
import { parseAntigravityReplay } from "./antigravity-replay";
import { antigravitySharedProcess } from "./shared-process-host";
import { assertNoPendingAntigravityRepair } from "./resident-repair";
import { assertAntigravityOrdinaryAttachment } from "./upgrade-work";
import { AntigravitySharedLocalHistory } from "./shared-local-history";
import { readSharedSlotLease } from "../../sessions/shared-slot-leases";
import { readActiveAntigravitySlotBindings } from "./shared-binding";
import { readAntigravityUpgradeBlockers } from "./upgrade-blocker-evidence";
import { managedSessionHasUnprovenCommands } from "../../sessions/managed-ledger-unproven";
import { withManagedLedgerReader } from "../../managed-ledger";

export function sharedAntigravityHistory(
  { store, providerEnvironment, antigravity }: SessionHistoryContext,
  catalog: AntigravityBindingCatalog,
  runtimeBootId: () => string | undefined,
) {
  if (!providerEnvironment) throw new Error("session-unavailable");
  const { dataDir, environment, launchRevision } = providerEnvironment;
  const authBase = canonicalize(path.join(userHome(environment), ".gemini"));
  const source = (nativeId: string, workspace: string) => {
    const read = catalog.sharedSource(store, store.id("antigravity", nativeId));
    if (!read || !read.binding.slotId) throw new Error("session-unavailable");
    const { binding, native: indexed } = read;
    if (
      lexicalPathIdentity(canonicalize(workspace)) !==
      lexicalPathIdentity(binding.workspaceRoot ?? binding.verifiedCwd)
    )
      throw new Error("session-unavailable");
    return {
      binding,
      version: read.version,
      session: {
        id: nativeId,
        workspace: binding.verifiedCwd,
        title: indexed.title,
        created_at: indexed.created_at,
        updated_at: indexed.updated_at,
      },
    };
  };
  const replay = async (nativeId: string, _deadline: number, workspace?: string) => {
    if (!workspace) throw new Error("session-unavailable");
    const initial = source(nativeId, workspace);
    assertNoPendingAntigravityRepair(dataDir, initial.binding.sessionId);
    const revision = launchRevision?.();
    const boot = runtimeBootId();
    const verifySource = () => {
      const { binding, version } = source(nativeId, workspace);
      assertNoPendingAntigravityRepair(dataDir, binding.sessionId);
      if (
        runtimeBootId() !== boot ||
        launchRevision?.() !== revision ||
        binding.createdAt !== initial.binding.createdAt ||
        binding.slotId !== initial.binding.slotId ||
        version.cliDatabaseIdentity !== initial.version.cliDatabaseIdentity
      )
        throw new Error("session-unavailable");
      return { binding, version };
    };
    const verify = () => {
      const { binding, version } = verifySource();
      assertAntigravityOrdinaryAttachment(
        { dataDir, runtimeBootId: boot },
        binding,
        version.cliDatabaseIdentity,
        false,
      );
    };
    verifySource();
    const executable = antigravity.controlExecutable();
    const owner = antigravitySharedProcess({
      authBase,
      dataDir: canonicalize(dataDir),
      executable,
      bindingHostId: managedBindingHostId(store.identitySalt()),
      environment: { ...process.env, ...environment },
      launchRevision,
    });
    const updates = await owner
      .history({
        nativeId,
        workspace: initial.session.workspace,
        slotId: initial.binding.slotId!,
        beforeDispatch: verify,
        beforeBusyProjection: verifySource,
        beforeStart: () => {
          verify();
          for (const neighbor of readActiveAntigravitySlotBindings(dataDir, initial.binding)) {
            const candidate = source(neighbor.nativeId, neighbor.verifiedCwd);
            if (
              candidate.binding.sessionId !== neighbor.sessionId ||
              candidate.binding.createdAt !== neighbor.createdAt ||
              candidate.binding.slotId !== neighbor.slotId
            )
              throw new AcpUndispatchedError("control-outcome-unconfirmed");
            const host = { dataDir, runtimeBootId: boot };
            assertAntigravityOrdinaryAttachment(
              host,
              neighbor,
              candidate.version.cliDatabaseIdentity,
              false,
            );
          }
        },
      })
      .catch((error: unknown) => {
        if (error instanceof AcpUndispatchedError && error.reason === "operation-busy")
          throw new Error(REMOTE_ERROR_CODES.operationBusy, { cause: error });
        throw error;
      });
    verify();
    return { session: initial.session, updates };
  };
  const coldEvents = async (
    nativeId: string,
    cursor: string | null,
    limit: number,
    workspace?: string,
    allowActiveWithoutOwner = false,
  ) => {
    if (!workspace) throw new Error("session-unavailable");
    const initial = source(nativeId, workspace);
    assertNoPendingAntigravityRepair(dataDir, initial.binding.sessionId);
    const lease = readSharedSlotLease(dataDir, authBase);
    // A slot can remain physically owned by the external Antigravity app while
    // AgentKib has no resident ACP owner.  The history path is still safe to
    // read when all of the evidence below is stable.  This branch never starts
    // an owner or sends a control frame.  Retired slots use the same proof.
    if (
      !lease ||
      (!allowActiveWithoutOwner && lease.state !== "retired") ||
      lease.slotId !== initial.binding.slotId
    ) {
      throw new Error("control-outcome-unconfirmed");
    }
    for (const neighbor of readActiveAntigravitySlotBindings(dataDir, initial.binding)) {
      if (neighbor.sessionId === initial.binding.sessionId) continue;
      if (neighbor.storageScope !== "shared-slot") throw new Error("control-outcome-unconfirmed");
      assertNoPendingAntigravityRepair(dataDir, neighbor.sessionId);
    }
    const boot = runtimeBootId();
    if (!boot) throw new Error("control-outcome-unconfirmed");
    const blockers = readAntigravityUpgradeBlockers(
      { dataDir, runtimeBootId: boot },
      initial.binding,
    );
    if (blockers.status !== "readable" || blockers.blockers.length > 0)
      throw new Error("control-outcome-unconfirmed");
    if (managedSessionHasUnprovenCommands(dataDir, initial.binding.sessionId))
      throw new Error("control-outcome-unconfirmed");
    const originPresent =
      withManagedLedgerReader(
        dataDir,
        (database) => {
          const row = database
            .prepare(
              `SELECT managed_session_origins.session_id, managed_session_origins.native_id,
                    managed_session_origins.device_id, managed_session_origins.workspace_id,
                    managed_session_origins.runtime_boot_id,
                    managed_session_origins.cli_database_identity,
                    managed_session_origins.request_fingerprint, managed_session_origins.claim_id,
                    managed_session_origins.create_request_id,
                    origin_state, c.session_id AS claim_session_id, c.device_id AS claim_device_id,
                    c.fingerprint AS claim_fingerprint, c.phase AS claim_phase,
                    c.evidence AS claim_evidence, c.result AS claim_result
               FROM managed_session_origins
               LEFT JOIN managed_commands c ON c.request_id=create_request_id
               WHERE managed_session_origins.session_id=?`,
            )
            .get(initial.binding.sessionId) as
            | {
                session_id: string;
                native_id: string;
                device_id: string;
                workspace_id: string;
                runtime_boot_id: string;
                cli_database_identity: string;
                request_fingerprint: string;
                claim_id: string;
                create_request_id: string;
                origin_state: string;
                claim_session_id?: string;
                claim_device_id?: string;
                claim_fingerprint?: string;
                claim_phase?: string;
                claim_evidence?: string | null;
                claim_result?: string | null;
              }
            | undefined;
          let evidence: Record<string, unknown> | undefined;
          let result: Record<string, unknown> | undefined;
          try {
            const parsedEvidence = row?.claim_evidence ? JSON.parse(row.claim_evidence) : undefined;
            const parsedResult = row?.claim_result ? JSON.parse(row.claim_result) : undefined;
            if (parsedEvidence && typeof parsedEvidence === "object")
              evidence = parsedEvidence as Record<string, unknown>;
            if (parsedResult && typeof parsedResult === "object")
              result = parsedResult as Record<string, unknown>;
          } catch {
            return false;
          }
          return (
            !!row &&
            row.session_id === initial.binding.sessionId &&
            row.native_id === initial.binding.nativeId &&
            row.device_id.length > 0 &&
            row.workspace_id === initial.binding.workspaceId &&
            row.runtime_boot_id.length > 0 &&
            row.cli_database_identity === initial.version.cliDatabaseIdentity &&
            row.request_fingerprint.length > 0 &&
            row.claim_id.length > 0 &&
            row.create_request_id.length > 0 &&
            row.origin_state === "accepted-completed" &&
            row.claim_session_id === row.claim_id &&
            row.claim_device_id === row.device_id &&
            row.claim_fingerprint === row.request_fingerprint &&
            row.claim_phase === "resolved" &&
            evidence?.operation === "create" &&
            evidence.workspaceId === row.workspace_id &&
            evidence.runtimeBootId === row.runtime_boot_id &&
            evidence.nativeId === row.native_id &&
            evidence.cliDatabaseIdentity === row.cli_database_identity &&
            result?.accepted === true &&
            result.completed === true &&
            result.completionObserved === true &&
            (result.controlOutcome === "accepted" ||
              (result.controlOutcome === undefined &&
                result.accepted === true &&
                result.completed === true &&
                result.completionObserved === true)) &&
            result.requestId === row.create_request_id &&
            result.sessionId === row.session_id &&
            result.nativeId === row.native_id &&
            result.deviceId === row.device_id &&
            result.workspaceId === row.workspace_id &&
            result.runtimeBootId === row.runtime_boot_id
          );
        },
        "no-wait",
      ) ?? false;
    if (!originPresent) throw new Error("control-outcome-unconfirmed");
    const local = new AntigravitySharedLocalHistory(environment, dataDir, initial.binding.slotId!);
    const supported = local.supports(nativeId);
    if (!supported) throw new Error("control-outcome-unconfirmed");
    return local.events(nativeId, cursor, limit, workspace);
  };
  const paging = new AntigravityPaging({
    // Prevent a cursor from crossing into the user's default library.
    executable: () => `shared:${dataDir}`,
    resolve: async (id, _deadline, workspace) => source(id, workspace!).session,
    replay,
  });
  return {
    coldEvents,
    coldDocument(
      id: string,
      summary: Parameters<typeof finishDocument>[0],
      workspace: string,
      allowActiveWithoutOwner = false,
    ) {
      return readEventDocument(summary, (cursor, limit) =>
        coldEvents(id, cursor, limit, workspace, allowActiveWithoutOwner),
      );
    },
    async events(nativeId: string, cursor: string | null, limit: number, workspace?: string) {
      // A new host has no in-memory owner. Read the already committed slot index directly,
      // keeping this path read-only and avoiding ACP initialize/load/close frames.
      const options = {
        authBase,
        dataDir: canonicalize(dataDir),
        executable: canonicalize(antigravity.controlExecutable()),
        bindingHostId: managedBindingHostId(store.identitySalt()),
        environment: { ...process.env, ...environment },
        launchRevision,
      };
      const owner = antigravitySharedProcess(options, "existing");
      if (!owner) return coldEvents(nativeId, cursor, limit, workspace, true);
      return paging.readEvents(nativeId, cursor, limit, workspace);
    },
    async document(id: string, summary: Parameters<typeof finishDocument>[0], workspace: string) {
      const existing = antigravitySharedProcess(
        {
          authBase,
          dataDir: canonicalize(dataDir),
          executable: canonicalize(antigravity.controlExecutable()),
          bindingHostId: managedBindingHostId(store.identitySalt()),
          environment: { ...process.env, ...environment },
          launchRevision,
        },
        "existing",
      );
      if (!existing)
        return readEventDocument(summary, (cursor, limit) =>
          coldEvents(id, cursor, limit, workspace, true),
        );
      const deadline = performance.now() + 15_000;
      const { updates } = await replay(id, deadline, workspace);
      const parsed = parseAntigravityReplay(updates, deadline);
      return finishDocument(
        { ...summary, title: parsed.title ?? summary.title },
        parsed.turns,
        parsed.losses,
      );
    },
  };
}
