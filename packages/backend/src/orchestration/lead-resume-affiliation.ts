import { DatabaseSync } from "node:sqlite";
import { REMOTE_ERROR_CODES } from "@agentkib/runtime-protocol";
import type { Lead, LeadRegistry } from "../orchestration-registry";
import { canonicalize, isDirectory, lexicalPathIdentity } from "../paths";
import { readCodexManagedAffiliation } from "../sessions/managed-affiliation-epoch";
import {
  assertReadDeliveryDatabase,
  type ReadDeliveryDatabase,
} from "../sessions/read-delivery-database";
import {
  readSessionAffiliationIndex,
  type SessionAffiliationIndex,
} from "../sessions/session-affiliation-epoch";
import { beginSqliteWrite, sqliteLockFailure } from "../sqlite-lock-timing";

export type ClaudeResumeAffiliation = {
  workspaceId: string | null;
  workspace?: string;
  proof: readonly string[];
};

type ClaudeBinding = { workspaceId: string | null; workspace?: string; epoch: string };

export function observeClaudeResumeAffiliation(
  owner: string | undefined,
  managed: ClaudeBinding | undefined,
  terminal: ClaudeBinding | undefined,
): ClaudeResumeAffiliation | undefined {
  if (!owner || !managed || !terminal) return;
  if (
    managed.workspaceId &&
    terminal.workspaceId &&
    (managed.workspaceId !== terminal.workspaceId || managed.workspace !== terminal.workspace)
  )
    return;
  return {
    workspaceId: managed.workspaceId ?? terminal.workspaceId,
    workspace: managed.workspace ?? terminal.workspace,
    proof: [owner, managed.epoch, terminal.epoch],
  };
}

type Affiliation = {
  agent: string;
  workspaceId: string;
  dependencies: readonly unknown[];
};

export type LeadAffiliationProof = { workspaceId: string; stamp: string };

const stale = () => new Error(REMOTE_ERROR_CODES.staleState);
const providers = { claude: "claude-code", codex: "codex" } as const;

function matchesRoot(actual: string, registered: string): boolean {
  return (
    lexicalPathIdentity(canonicalize(actual)) === lexicalPathIdentity(canonicalize(registered))
  );
}

function closeIndex(database: DatabaseSync): void {
  // Closing releases the reservation, even if the preceding rollback failed. A successful
  // delegation commit must not be reported as a refusal because releasing the catalog threw.
  try {
    if (database.isTransaction) database.exec("ROLLBACK");
  } finally {
    database.close();
  }
}

export class LeadResumeAffiliations {
  constructor(
    private readonly source: ReadDeliveryDatabase | undefined,
    private readonly claude: (id: string) => ClaudeResumeAffiliation | undefined,
    private readonly knownClaudeWorkspace: (id: string) => string | null | undefined,
  ) {}

  #open(write: boolean) {
    const source = this.source;
    if (!source?.database || !source.directory) throw stale();
    assertReadDeliveryDatabase(source);
    const connection = new DatabaseSync(source.entry, { readOnly: !write });
    try {
      connection.exec("PRAGMA busy_timeout = 0");
      if (write) beginSqliteWrite(connection, "shared-store");
      else connection.exec("BEGIN");
      assertReadDeliveryDatabase(source);
      const index = readSessionAffiliationIndex(connection);
      if (!index) throw stale();
      return { connection, index };
    } catch (error) {
      closeIndex(connection);
      throw error;
    }
  }

  observe<T>(read: (index: SessionAffiliationIndex) => T): T | undefined {
    try {
      const { connection, index } = this.#open(false);
      try {
        return read(index);
      } finally {
        closeIndex(connection);
      }
    } catch {
      // Ordinary status is still available when the affiliation cannot be proved.
      return undefined;
    }
  }

  /** Prepare the ledger before reserving the directory. The callback includes ledger COMMIT. */
  commit<T>(
    registry: LeadRegistry,
    consume: (index: SessionAffiliationIndex, ledger: DatabaseSync) => T,
  ): T {
    let ledger: DatabaseSync;
    try {
      ledger = registry.prepareResumeWrite();
    } catch {
      throw stale();
    }
    try {
      return this.#reserve((index) => consume(index, ledger));
    } catch (error) {
      if (sqliteLockFailure(error)) throw stale();
      throw error;
    } finally {
      try {
        if (ledger.isOpen) ledger.close();
      } catch {
        console.warn("Could not close the Lead resume ledger connection cleanly");
      }
    }
  }

  #reserve<T>(consume: (index: SessionAffiliationIndex) => T): T {
    let held: { connection: DatabaseSync; index: SessionAffiliationIndex };
    try {
      held = this.#open(true);
    } catch {
      throw stale();
    }
    try {
      return consume(held.index);
    } finally {
      try {
        closeIndex(held.connection);
      } catch {
        console.warn("Could not release the Lead resume catalog reservation cleanly");
      }
    }
  }

  #resolve(
    index: SessionAffiliationIndex,
    ledger: DatabaseSync,
    id: string,
  ): Affiliation | undefined {
    const entry = index.session(id);
    if (!entry) return;
    const codex = readCodexManagedAffiliation(ledger, id);
    if (!codex) return;
    const claude = this.claude(id);
    if (entry.kind === "indexed") {
      const knownClaude = this.knownClaudeWorkspace(id);
      if (knownClaude === undefined) return;
      if (knownClaude && (entry.agent !== providers.claude || knownClaude !== entry.workspaceId))
        return;
      const registration = index.workspace(entry.workspaceId);
      if (!registration || !isDirectory(registration.canonicalPath)) return;
      if (
        codex.kind === "managed" &&
        (entry.agent !== providers.codex ||
          codex.workspaceId !== entry.workspaceId ||
          !matchesRoot(codex.workspace, registration.canonicalPath))
      )
        return;
      if (
        claude?.workspaceId &&
        (!claude.workspace || !matchesRoot(claude.workspace, registration.canonicalPath))
      )
        return;
      return {
        agent: entry.agent,
        workspaceId: entry.workspaceId,
        dependencies: [
          "index",
          entry.epoch,
          registration.epoch,
          [codex.kind, codex.ledgerEpoch, codex.sessionEpoch],
          claude?.proof,
        ],
      };
    }
    if (!claude || (codex.kind === "managed" && claude.workspaceId)) return;
    const codexWorkspace = codex.kind === "managed" ? codex : undefined;
    const workspaceId = claude.workspaceId ?? codexWorkspace?.workspaceId;
    if (!workspaceId) return;
    const registration = index.workspace(workspaceId);
    const workspace = claude.workspaceId ? claude.workspace : codexWorkspace?.workspace;
    if (
      !registration ||
      !workspace ||
      !isDirectory(registration.canonicalPath) ||
      !matchesRoot(workspace, registration.canonicalPath)
    )
      return;
    return {
      agent: claude.workspaceId ? providers.claude : providers.codex,
      workspaceId,
      dependencies: [
        "outside-index",
        entry.epoch,
        registration.epoch,
        claude.proof,
        [codex.kind, codex.ledgerEpoch, codex.sessionEpoch, codexWorkspace?.nativeId],
      ],
    };
  }

  prove(
    index: SessionAffiliationIndex,
    ledger: DatabaseSync,
    lead: Lead,
  ): LeadAffiliationProof | undefined {
    try {
      return this.#prove(index, ledger, lead);
    } catch {
      // A failing read may not substitute for a known missing binding.
      return undefined;
    }
  }

  #prove(
    index: SessionAffiliationIndex,
    ledger: DatabaseSync,
    lead: Lead,
  ): LeadAffiliationProof | undefined {
    const catalog = this.source?.database;
    if (!ledger.isTransaction || !catalog) return;
    const principal = this.#resolve(index, ledger, lead.sessionId);
    if (!principal) return;
    const seen = new Set([lead.sessionId]);
    const members: string[] = [];
    for (const lane of lead.lanes) {
      if (seen.has(lane.sessionId)) return;
      seen.add(lane.sessionId);
      const affiliation = this.#resolve(index, ledger, lane.sessionId);
      if (
        affiliation?.workspaceId !== lane.workspaceId ||
        affiliation.agent !== (lane.agent ?? "codex")
      )
        return;
      members.push(JSON.stringify(["worker", lane.id, lane.sessionId, affiliation]));
    }
    return {
      workspaceId: principal.workspaceId,
      stamp: JSON.stringify([
        "project-agent-pause-affiliation-v1",
        catalog,
        index.epoch,
        ["lead", lead.sessionId, principal],
        members.sort(),
      ]),
    };
  }
}
