import type { ReadStateTarget } from "../../conversation-read-state";
import { canonicalize } from "../../paths";
import type { ManagedAttributionChange } from "../../scope-versions";
import {
  claudeAffiliationIdentity,
  claudeManagedSessionIdPattern as sessionIdPattern,
  readClaudeAffiliationRecord,
  type ClaudeRecord,
} from "./claude-managed-record";
import {
  ClaudeWorkspaceAffiliations,
  type ClaudeWorkspaceAffiliation,
  type ClaudeWorkspaceWitness,
} from "./claude-workspace-affiliation";

type Source = {
  available(): boolean;
  file(id: string): string;
  load(id: string): ClaudeRecord | null;
  validate(record: ClaudeRecord): void;
  transcript(record: ClaudeRecord): string;
};

export class ClaudeManagedAffiliation {
  readonly #epochs = new ClaudeWorkspaceAffiliations();

  constructor(private readonly source: Source) {}

  /** The workspace a managed session belongs to, also before the first turn is indexed. */
  workspace = (id: string): string | null => {
    if (!sessionIdPattern.test(id)) return null;
    const record = this.source.load(id);
    return record && !record.released ? record.workspaceId : null;
  };

  /** Detect contrary current metadata without requiring it to grant affiliation. */
  readWorkspace = (id: string): string | null | undefined => {
    try {
      const record = readClaudeAffiliationRecord(this.source.file(id), id);
      return record && !record.released ? record.workspaceId : null;
    } catch {
      return undefined;
    }
  };

  readStateTarget = (id: string): ReadStateTarget | null => {
    if (!sessionIdPattern.test(id)) return null;
    const record = this.source.load(id);
    if (!record || (record.released && record.adopted)) return null;
    this.source.validate(record);
    let transcript: string | null = null;
    try {
      transcript = this.source.transcript(record);
    } catch {
      /* A fresh turn may not have a transcript yet. */
    }
    return {
      provider: "claude-code",
      home: record.home,
      nativeId: record.nativeId,
      workspace: record.workspace,
      transcript,
    };
  };

  /** Must be observed under the owning runtime's verified data-root lease. */
  observe = (id: string): ClaudeWorkspaceAffiliation | undefined => {
    if (!this.source.available() || !sessionIdPattern.test(id)) return;
    let record: ClaudeRecord | null;
    try {
      record = readClaudeAffiliationRecord(this.source.file(id), id);
    } catch {
      this.#epochs.renewLease(id);
      return;
    }
    const epoch = this.#epochs.observe(id, claudeAffiliationIdentity(record));
    if (!epoch) return;
    if (!record || record.released) return { kind: "absent", workspaceId: null, epoch };
    try {
      this.source.validate(record);
      return {
        kind: "bound",
        workspaceId: record.workspaceId,
        workspace: canonicalize(record.registeredWorkspace ?? record.workspace),
        epoch,
      };
    } catch {
      this.#epochs.renewLease(id);
      return;
    }
  };

  capture = (id: string): ClaudeWorkspaceWitness | undefined => {
    const fact = this.observe(id);
    if (!fact) return;
    return {
      fact,
      validate: () => {
        const current = this.observe(id);
        return (
          current?.epoch === fact.epoch &&
          current.workspaceId === fact.workspaceId &&
          (fact.kind === "absent" ||
            (current.kind === "bound" && current.workspace === fact.workspace))
        );
      },
      liveAt: () => this.#epochs.current(id, fact.epoch),
    };
  };

  replacement(record: ClaudeRecord, onReplaced?: (change: ManagedAttributionChange) => void) {
    const publish = this.#epochs.replacement(record.id, claudeAffiliationIdentity(record));
    if (!publish) return onReplaced;
    return (change: ManagedAttributionChange) => {
      publish();
      onReplaced?.(change);
    };
  }

  removed(sessionId: string) {
    this.#epochs.replacement(sessionId, null)?.();
  }
}
