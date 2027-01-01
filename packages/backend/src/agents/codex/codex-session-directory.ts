import { lstatSync } from "node:fs";
import type { SessionReaders } from "../../session-readers";
import type { BackendStore } from "../../store";
import type { ExternalTurn } from "./codex-external-turns";
import { indexedCodexIdentity } from "./managed-session-catalog";

export type CodexEventRead = {
  sessionId: string;
  cursor?: string | null;
  limit: number;
  retainCursor?: boolean;
};

type IndexedReadHost = Readonly<{
  dataDir: string;
  store: BackendStore;
  sessions: SessionReaders;
  indexGeneration(): bigint;
  indexEnabled(): boolean;
  runOperation<T>(run: () => Promise<T>): Promise<T>;
}>;

export class CodexIndexedReads {
  constructor(private readonly host: IndexedReadHost) {}

  /** Verify access on every poll. Managed sessions read through their event ledger. */
  indexedCodexHistoryVersion(sessionId: string): Promise<string | null> {
    return this.host.runOperation(async () => {
      const generation = this.host.indexGeneration();
      let resolved: ReturnType<SessionReaders["resolve"]> | undefined;
      const resolve = () => (resolved ??= this.host.sessions.resolve(sessionId));
      const before = await this.#indexedCodexEventScope(sessionId, resolve);
      if (!before) return null;
      const source = await resolve();
      if (source.summary.agent !== "codex" || !source.transcript) return null;
      let info;
      try {
        info = lstatSync(source.transcript, { bigint: true });
      } catch {
        // Missing metadata disables cache reuse. The ordinary events read still checks access.
      }
      if (info && !info.isFile()) throw new Error("session-unavailable");
      const after = await this.#indexedCodexEventScope(sessionId, resolve);
      if (before !== after) throw new Error("session-unavailable");
      if (!info || generation !== this.host.indexGeneration()) return null;
      return JSON.stringify([
        String(generation),
        before,
        this.host.sessions.codexHome(),
        source.native.native_ref,
        source.workspace,
        source.transcript,
        ...[info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String),
      ]);
    });
  }

  /** Serve an indexed page without assembling the directory. */
  async indexedCodexEvents(request: CodexEventRead) {
    const generation = this.host.indexGeneration();
    const before = await this.#indexedCodexEventScope(request.sessionId);
    if (!before) return { handled: false as const };
    const page = await this.host.sessions.events({
      sessionId: request.sessionId,
      cursor: request.cursor ?? null,
      limit: request.limit,
      retainCursor: request.retainCursor !== false,
    });
    const after = await this.#indexedCodexEventScope(request.sessionId);
    if (before !== after || generation !== this.host.indexGeneration())
      throw new Error("session-unavailable");
    return { handled: true as const, page };
  }

  /** Resolve only this catalog row and verify native ownership before returning its scope. */
  async indexedCodexCatalogScope(sessionId: string, includeRefusal = false) {
    const generation = this.host.indexGeneration();
    const scope = this.#registeredIndexedCodexScope(sessionId, false);
    if (!scope) return { session: null };
    const { dataDir, store, sessions } = this.host;
    const identity = await indexedCodexIdentity(dataDir, store, sessions, sessionId, "catalog");
    if (identity === "unverified" || (identity === "alias" && !includeRefusal))
      return { session: null };
    if (
      generation !== this.host.indexGeneration() ||
      JSON.stringify(scope) !== JSON.stringify(this.#registeredIndexedCodexScope(sessionId, false))
    )
      return { session: null };
    if (identity === "alias") return { session: null, refusal: identity };
    return { session: { id: sessionId, workspace_id: scope[0], agent: "codex" as const } };
  }

  async #indexedCodexEventScope(
    sessionId: string,
    resolve = () => this.host.sessions.resolve(sessionId),
  ): Promise<string | null> {
    const scope = this.#registeredIndexedCodexScope(sessionId, true);
    const { dataDir, store, sessions } = this.host;
    return scope &&
      (await indexedCodexIdentity(dataDir, store, sessions, sessionId, "events", resolve)) ===
        "distinct"
      ? JSON.stringify(scope)
      : null;
  }

  #registeredIndexedCodexScope(sessionId: string, requireReadable: boolean) {
    const row = this.host.store.sessions.get(sessionId);
    if (
      row?.agent !== "codex" ||
      (requireReadable && row.availability !== "readable") ||
      !this.host.indexEnabled() ||
      this.host.store.sessions.codexClassificationStale(sessionId)
    )
      return null;
    // Registration uses the exact catalog ID. workspacePath also accepts a manifest alias.
    const workspace = this.host.store.sessions.sql.one(
      "SELECT canonical_path FROM workspaces WHERE id=?",
      row.workspace_id,
    )?.canonical_path;
    return typeof workspace === "string"
      ? ([row.workspace_id, workspace, row.created_at] as const)
      : null;
  }
}

type CatalogRunner = {
  state: { status: string };
  retiring?: boolean;
  retirementFailed?: boolean;
};

type CatalogOwnership = { checkedAt: number; reason: string | null };
type CatalogObservation = { at: number; status: string; reason: string | null };

export function projectCodexCatalogContinuation<T extends { id: string }>(
  session: T,
  runtime: { reason: string | null } | null,
  externalTurns: ReadonlyMap<string, ExternalTurn>,
  runner: CatalogRunner | undefined,
  ownership: CatalogOwnership | undefined,
  observe: () => CatalogObservation | undefined,
) {
  const reason = ownership && Date.now() - ownership.checkedAt < 5000 ? ownership.reason : null;
  const observation = observe();
  const observed =
    observation && Date.now() - observation.at < 5000
      ? {
          status: observation.status,
          executionLocation: null,
          ownershipReason: null,
          reason: observation.reason,
        }
      : undefined;
  const unsafeObservation =
    observed && ["control-outcome-unconfirmed", "session-retiring"].includes(observed.reason ?? "");
  const continuation = runner?.retiring
    ? {
        status: runner.retirementFailed ? "outcome-unknown" : "idle",
        executionLocation: "agentkib",
        ownershipReason: null,
        reason: runner.retirementFailed ? "control-outcome-unconfirmed" : "session-retiring",
      }
    : runner
      ? {
          status: runner.state.status,
          executionLocation: "agentkib",
          ownershipReason: null,
          ...(runner.state.status === "outcome-unknown"
            ? { reason: "control-outcome-unconfirmed" }
            : {}),
        }
      : unsafeObservation
        ? observed
        : runtime?.reason
          ? {
              status: "unsupported",
              executionLocation: null,
              ownershipReason: null,
              reason: runtime.reason,
            }
          : reason
            ? {
                status: "idle",
                executionLocation: reason === "codex-owner-busy" ? "external" : null,
                ownershipReason: reason,
                reason,
              }
            : observed;
  // A resident runner reports its own turns, so only a session without one shows a
  // turn that runs elsewhere.
  const externalTurn = runner ? undefined : externalTurns.get(session.id);
  const shown = externalTurn ? { ...session, externalTurn } : session;
  return continuation ? { ...shown, continuation } : shown;
}
