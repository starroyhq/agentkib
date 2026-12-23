import path from "node:path";
import { lstatSync, statSync } from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { ManagedRecord } from "./managed-records";

export const workspaceResumeConsentSchema = z.strictObject({
  intent: z.string().regex(/^[a-f0-9]{64}$/),
  requestId: z.string().uuid().optional(),
  tickets: z.record(z.string().min(1).max(256), z.string().uuid()),
});

type Consent = z.infer<typeof workspaceResumeConsentSchema>;
const currentConsent = new AsyncLocalStorage<Consent | undefined>();
export const codexWorkspaceResume = () => currentConsent.getStore();
export const withCodexWorkspaceResume = <T>(consent: Consent | undefined, run: () => T) =>
  currentConsent.run(consent, run);

function sourceIdentity(record: ManagedRecord, version: string) {
  const workspace = statSync(record.workspace, { bigint: true });
  const cwd = statSync(record.cwd ?? record.workspace, { bigint: true });
  return JSON.stringify([
    record.id,
    record.workspace_id,
    version,
    record.snapshot?.revision ?? 0,
    String(workspace.dev),
    String(workspace.ino),
    String(cwd.dev),
    String(cwd.ino),
  ]);
}

export type WorkspaceResumeTicket = {
  sessionId: string;
  source: string;
  intent: string;
  expiresAt: number;
};

type AttachmentPublication = (id: string, change: () => void) => Promise<void> | void;
type PendingAttachment = { version: string | undefined; settled: Promise<void> };

export class CodexWorkspaceResumeTickets {
  readonly #pending = new Map<string, WorkspaceResumeTicket>();
  readonly #attached = new Map<string, string>();

  readonly #pendingAttachments = new Map<string, PendingAttachment>();

  constructor(
    private readonly publishAttachment: AttachmentPublication = (_, change) => change(),
  ) {}

  issue(record: ManagedRecord, version: string, intent: string) {
    const now = Date.now();
    for (const [key, ticket] of this.#pending)
      if (ticket.expiresAt <= now) this.#pending.delete(key);
    if (this.#pending.size >= 128) throw new Error("operation-busy");
    const ticket = randomUUID();
    const expiresAt = now + 120_000;
    this.#pending.set(ticket, {
      sessionId: record.id,
      source: sourceIdentity(record, version),
      intent,
      expiresAt,
    });
    return { ticket, expiresAt, sessionId: record.id, restriction: "workspace-only" as const };
  }

  take(sessionId: string, consent: Consent): WorkspaceResumeTicket | undefined {
    const key = Object.hasOwn(consent.tickets, sessionId) ? consent.tickets[sessionId] : undefined;
    if (!key) return;
    const ticket = this.#pending.get(key);
    if (
      !ticket ||
      ticket.sessionId !== sessionId ||
      ticket.intent !== consent.intent ||
      ticket.expiresAt <= Date.now()
    )
      throw new Error("stale-or-disabled-control");
    this.#pending.delete(key);
    return ticket;
  }

  verify(ticket: WorkspaceResumeTicket, record: ManagedRecord, version: string): void {
    if (ticket.source !== sourceIdentity(record, version) || ticket.expiresAt <= Date.now())
      throw new Error("stale-or-disabled-control");
  }

  attached(id: string, version: string | undefined): Promise<void> | void {
    if (version) return this.#replaceAttachment(id, version);
  }

  attachmentPending(id: string): boolean {
    return this.#pendingAttachments.has(id);
  }

  hasAttachment(id: string): boolean {
    return this.#attached.has(id);
  }

  holds(record: ManagedRecord, version: string | undefined): boolean {
    const held = this.#attached.get(record.id);
    if (!held) return false;
    if (record.released || !version || held !== version) {
      this.released(record.id);
      return false;
    }
    return true;
  }

  released(id: string): Promise<void> | void {
    return this.#replaceAttachment(id, undefined);
  }

  #replaceAttachment(id: string, version: string | undefined): Promise<void> | void {
    const pending = this.#pendingAttachments.get(id);
    if (version === (pending ? pending.version : this.#attached.get(id))) return pending?.settled;
    const update = this.publishAttachment(id, () => {
      if (version) this.#attached.set(id, version);
      else this.#attached.delete(id);
    });
    if (update) {
      const settled = update.finally(() => {
        if (this.#pendingAttachments.get(id)?.settled === settled)
          this.#pendingAttachments.delete(id);
      });
      this.#pendingAttachments.set(id, { version, settled });
      return settled;
    }
  }
}

export function tempWriteRefusal(item: Record<string, unknown>, workspace: string, tmpdir: string) {
  if (
    item.type !== "commandExecution" ||
    item.status !== "failed" ||
    typeof item.aggregatedOutput !== "string"
  )
    return false;
  const normalize = (value: string) =>
    path.resolve(value).replace(/^\/private\/tmp(?=\/|$)/, "/tmp");
  const contains = (root: string, file: string) => {
    const relative = path.relative(normalize(root), normalize(file));
    return (
      relative !== "" &&
      !relative.startsWith(".." + path.sep) &&
      relative !== ".." &&
      !path.isAbsolute(relative)
    );
  };
  return item.aggregatedOutput
    .slice(-8192)
    .split("\n")
    .some((line) => {
      const file =
        /(?:^|[ :])["'`]?(\/[^:"'`]+?)["'`]?: (?:Operation not permitted|Permission denied|Read-only file system)$/.exec(
          line,
        )?.[1];
      return (
        !!file && !contains(workspace, file) && (contains("/tmp", file) || contains(tmpdir, file))
      );
    });
}

export function codexRolloutVersion(record: ManagedRecord, transcript: string): string | undefined {
  const info = lstatSync(transcript, { bigint: true });
  if (!info.isFile()) return;
  return createHash("sha256")
    .update(
      [
        record.native_id,
        record.cwd,
        info.dev,
        info.ino,
        info.size,
        info.mtimeNs,
        info.ctimeNs,
      ].join("\0"),
    )
    .digest("hex");
}
