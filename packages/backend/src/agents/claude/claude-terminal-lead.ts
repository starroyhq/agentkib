import type { ClaudeTerminalResumeClaim } from "./claude-bridge-refusal";
import type { ClaudeRecord } from "./claude-managed-record";
import type { ClaudeSessionOwnerProbe } from "./claude-session-owner";
import { assertNewClaudeForeground } from "./claude-terminal-handback";

/** Returns true when the same terminal lease has completed regular handback. */
export type VerifyClaudeTerminalLead = (
  assertCurrent: () => void,
  upgrade: boolean,
) => Promise<boolean>;

export function mayAttachClaudeTerminalLead(claim: ClaudeTerminalResumeClaim): boolean {
  return claim.source === "reconnect" && !!claim.bindingId && claim.allowLeadOnly?.() === true;
}

async function proveClaudeTerminalLead(
  probe: ClaudeSessionOwnerProbe,
  record: ClaudeRecord,
  claim: ClaudeTerminalResumeClaim,
  validate: () => void,
): Promise<(assertCurrent: () => void) => Promise<void>> {
  const observe = async () => {
    // Include the former managed PID when verifying the sole owner of the transcript.
    const foreground = await probe.foregroundProcess(
      record.nativeId,
      undefined,
      null,
      record.workspace,
      true,
    );
    assertNewClaudeForeground(record, foreground, claim.instanceId);
    return foreground;
  };
  const initial = await observe();
  validate();
  claim.assertAuthorized();
  if (!claim.allowLeadOnly?.()) throw new Error("held:writer-unconfirmed");
  return async (assertCurrent) => {
    const current = await observe();
    if (initial.pid !== current.pid || initial.start !== current.start)
      throw new Error("held:terminal-unverified");
    validate();
    assertCurrent();
  };
}

export async function acquireClaudeTerminalLead(options: {
  probe: ClaudeSessionOwnerProbe;
  record: ClaudeRecord;
  claim: ClaudeTerminalResumeClaim;
  lock: () => (() => void) | null | undefined;
  validate: () => void;
  canUpgrade: () => boolean;
  upgrade: (
    claim: ClaudeTerminalResumeClaim,
    accept: (returned?: boolean) => void,
  ) => Promise<void>;
  accept: (returned?: boolean, leadOnly?: VerifyClaudeTerminalLead) => void;
}): Promise<void> {
  const { probe, record, claim, validate } = options;
  const release = options.lock();
  if (release === null) throw new Error("held:lease-pending");
  try {
    const verify = await proveClaudeTerminalLead(probe, record, claim, validate);
    options.accept(undefined, async (assertCurrent, upgrade) => {
      await verify(assertCurrent);
      if (!upgrade || !options.canUpgrade()) return false;
      let returned = false;
      await options
        .upgrade({ ...claim, allowLeadOnly: undefined, assertAuthorized: assertCurrent }, () => {
          returned = true;
        })
        .catch(() => undefined);
      assertCurrent();
      return returned;
    });
  } finally {
    release?.();
  }
}
