// Audit the authorization and commit sites, resolving line numbers against the
// checkout under test. A function name in the table alone would also match a dead call site.
const locations = {
  "private.admit": [
    [
      "sessions/queue-personal-send.ts",
      "? { ...evidence, ...queueRootEvidence(envelope, item, attemptId) }",
    ],
    [
      "sessions/queue-private-evidence.ts",
      "return { evidence: queueRootEvidence(envelope, item, submission.requestId) };",
    ],
  ],
  "private.edit": [
    ["sessions/queue-private-evidence.ts", "const proof = appendQueueProof("],
    [
      "agents/claude/claude-host-queue-command.ts",
      "const proof = queueProof?.(state.work, result, fingerprint, evidence);",
    ],
  ],
  "private.reopen": [
    [
      "sessions/personal-queue-attempt-facts.ts",
      'if (readQueuePrivateEvidence(db, item, scope).status === "invalid") return false;',
    ],
    ["sessions/queue-private-evidence.ts", "seen.size !== events.length + 1 ||"],
    ["sessions/queue-private-evidence.ts", "tail.digest !== latestDigest ||"],
  ],
  "private.migration": [
    [
      "agents/dsh/dsh-queue-migration.ts",
      'if (cutCursor !== null && !recordMigrationRoot(db, target, row)) return "blocked";',
    ],
  ],
  "private.migration-reopen": [
    ["sessions/dsh-queue-origin.ts", "privateEvidence.migration.signature !== row.signature"],
    [
      "sessions/dsh-queue-origin.ts",
      'return privateEvidence.status === "verified" && privateEvidence.migration',
    ],
  ],
  "private.prepare": [
    [
      "agents/claude/claude-host-state.ts",
      "const frozenProof = target && freezeQueuedProof(database, item, target);",
    ],
  ],
  "private.dispatch-claim": [
    ["sessions/control-claim-observation.ts", "scheduledQueueProof(database, dispatch, {"],
  ],
  "private.dispatch-handoff": [
    ["sessions/serial-queue-reservation.ts", "const permit = authorizeSerialQueueHandoff("],
    [
      "sessions/serial-queue-dispatch.ts",
      '(versioned.status === "verified" && versioned.latestAttempt === request.requestId)) &&',
    ],
  ],
  "private.settle": [
    [
      "sessions/serial-queue-dispatch.ts",
      'H: serialQueueItemMayAdvance(database, state.work, item, target) ? "P" : "X",',
    ],
  ],
  "private.renumber": [
    [
      "sessions/serial-queue-dispatch.ts",
      "const proved = synchronousQueueRefusalProof(database, current, {",
    ],
    ["sessions/serial-session-queue.ts", "noRegistrationProof:"],
  ],
  "private.withdraw": [
    ["sessions/queue-private-evidence.ts", 'operation === "queue-update" ? "edit" : "withdraw",'],
    ["sessions/serial-session-queue.ts", "const proof = withdrawQueuedUploads("],
  ],
  "private.retain": [
    ["sessions/queue-private-evidence.ts", "WHERE key IN ('queueProofV1','queueTailV1')"],
    [
      "sessions/managed-receipt-retention.ts",
      "const evidence = stripLargeFields(row.evidence, payloadFields);",
    ],
  ],
  "queue.admit": [
    [
      "sessions/serial-session-queue.ts",
      "if (!authorizeQueueInsertion(database, state, insertion, item, false, beforeAppend))",
    ],
    ["sessions/queue-personal-send.ts", "queueIdsAvailable(database, ids),"],
    ["sessions/queue-store-commit.ts", "!receiptProvesAdmission(database, scope, intent, item)"],
  ],
  "queue.reserve-numbers": [["sessions/queue-evidence-snapshot.ts", '"$.queueTailV1.requestId",']],
  "queue.publish": [
    [
      "sessions/serial-queue-dispatch.ts",
      "return !scope || unusedSerialAttempt(database, state, item, scope) ? structuredClone(item) : null;",
    ],
  ],
  "queue.claim": [
    [
      "sessions/control-claim-observation.ts",
      "if (current?.requestId === requestId) dispatch?.assertPermit();",
    ],
    [
      "sessions/control-claim-observation.ts",
      'queueClaimOwnership(database, { ...dispatch, requestId }) === "P"',
    ],
  ],
  "queue.prepare": [
    ["sessions/serial-session-queue.ts", "permit.item.id === request.itemId &&"],
    ["sessions/serial-session-queue.ts", "permit.revision === request.expectedRevision &&"],
    [
      "sessions/serial-queue-reservation.ts",
      'if (decision.effect !== "allow-prepare") throw new Error("stale-schedule-item");',
    ],
    [
      "agents/claude/claude-host-state.ts",
      "const permit = this.#reservations.authorizePreparation(",
    ],
    [
      "sessions/queue-store-commit.ts",
      "const schedule = consumeQueueSchedulePermit(database, scope, before, intent);",
    ],
  ],
  "queue.replay": [
    ["sessions/control-receipts.ts", "if (previous.fingerprint !== fingerprint)"],
    ["agents/claude/claude-host-queue-command.ts", "replayed = true;"],
    ["sessions/control-receipts.ts", "replayQueueEffectReceipt(current, result, {"],
  ],
  "queue.edit": [
    ["sessions/serial-session-queue.ts", "if (access.unconfirmed || !verified(item))"],
    ["sessions/queue-private-evidence.ts", 'operation === "queue-update" ? "edit" : "withdraw",'],
  ],
  "queue.reorder": [
    [
      "sessions/serial-session-queue.ts",
      "serialQueueItemMayAdvance(database, state.work, item, target, facts),",
    ],
    [
      "sessions/queue-store-commit.ts",
      "if (!reordered || !matches(reordered.work, after.work)) return false;",
    ],
  ],
  "queue.dispatch": [
    ["sessions/serial-queue-reservation.ts", "assertQueuedDispatchAttempt(item, held.item);"],
    ["sessions/serial-session-queue.ts", "markDispatch();"],
    ["sessions/serial-queue-reservation.ts", "const permit = authorizeSerialQueueHandoff("],
    [
      "sessions/queue-store-commit.ts",
      "const schedule = consumeQueueSchedulePermit(database, scope, before, intent);",
    ],
  ],
  "queue.settle": [
    [
      "sessions/queue-store-commit.ts",
      "return matches(after, acceptedSettlementState(before, intent.itemId));",
    ],
    [
      "sessions/serial-queue-dispatch.ts",
      "const scopeMatches = belongsToScheduledSend(row, evidence, request, scope);",
    ],
    [
      "sessions/serial-queue-dispatch.ts",
      'B: attempt.source?.(database, declarations) ?? (physicalClaim ? "M" : "P"),',
    ],
  ],
  "queue.clear-body": [
    [
      "sessions/serial-queue-dispatch.ts",
      'if (transition === "settle-delivery") return "accepted";',
    ],
    ["agents/claude/claude-serial-settlement.ts", "completeClaudeHostWork("],
  ],
  "queue.withdraw": [
    [
      "sessions/queue-store-commit.ts",
      "return validControlWithdrawal(database, before, after, intent, currentBoot);",
    ],
    ["sessions/queue-store-commit.ts", "tail.verify("],
    [
      "sessions/worker-queue-withdrawal.ts",
      "if (!serialPersonalQueueIsVerified(database, state.work, item, scope, facts)) continue;",
    ],
    ["sessions/serial-session-queue.ts", "if (access.unconfirmed || !verified(item))"],
  ],
  "queue.clean-attachments": [
    [
      "sessions/queued-acp-uploads.ts",
      "!serialPersonalQueueIsVerified(database, withdrawal.work, current, scope) ||",
    ],
    [
      "sessions/personal-queue-attempt-facts.ts",
      "if (linked && !verifiedWithdrawal(db, origin, scope, itemId, initial, custody, linked))",
    ],
  ],
  "queue.legacy-withdrawal": [
    [
      "sessions/personal-queue-attempt-facts.ts",
      "if (linked && !verifiedWithdrawal(db, origin, scope, itemId, initial, custody, linked))",
    ],
  ],
  "queue.legacy-acp-admission": [
    ["sessions/queue-private-evidence.ts", ": stableJson(request)"],
    ["sessions/queue-private-evidence.ts", "priorWithdrawalBlocks(db, item, scope, envelope)"],
  ],
  "queue.legacy-text-withdrawal": [
    ["sessions/queue-private-evidence.ts", "priorWithdrawalBlocks(db, item, scope, envelope)"],
  ],
  "queue.resume": [
    [
      "sessions/serial-queue-resume.ts",
      "if (!codex && !serialPendingOriginsVerified(database, state, scope))",
    ],
  ],
  "queue.release-permit": [
    ["sessions/serial-queue-dispatch.ts", "export function releaseSerialQueueItem("],
  ],
  "queue.restore-report": [
    [
      "sessions/serial-queue-dispatch.ts",
      "const wake = refusal.report && refusal.returnReport(refusal.report, database);",
    ],
    ["orchestration/queued-lead-report.ts", "const returnedToLead = registry.returnQueuedReport("],
  ],
  "queue.refusal-without-claim": [
    [
      "sessions/serial-queue-dispatch.ts",
      'G: attempt.reportHeld || (!row && registrationRequired) ? "M" : "P",',
    ],
  ],
  "queue.renumber": [
    [
      "sessions/queue-dispatch-lineage.ts",
      "if (!unwrittenQueueClaim(db, attempt, scope, deviceId, originalText)) return false;",
    ],
    ["sessions/serial-queue-dispatch.ts", ": queueIdsAvailable(database, [replacement.id]))),"],
    [
      "sessions/queue-dispatch-lineage.ts",
      "if (row.fingerprint !== scheduledSendFingerprint(request, scope.executionMode)) return false;",
    ],
    [
      "sessions/queue-dispatch-lineage.ts",
      'if (current?.[14] === "4" && (alreadyReferenced(derived) || personalQueueClaim(db, derived))) {',
    ],
  ],
  "queue.reopen": [
    [
      "sessions/provider-policy-work.ts",
      "queuePrivateEvidence.latestAttempt === item.requestId &&",
    ],
  ],
  "queue.legacy-envelope": [
    [
      "sessions/provider-policy-work.ts",
      "const consistent = !hasEnvelope || hasActivationSendFingerprint(row, scope, item, id);",
    ],
  ],
  "migration.cut": [["agents/dsh/dsh-queue-migration.ts", "!isDeepStrictEqual(row.copy, copy) ||"]],
  "migration.publish": [
    [
      "agents/dsh/dsh-queue-migration.ts",
      'if (!queueIdsAvailable(db, [row.queueId, attemptId], owner)) return "blocked";',
    ],
    [
      "agents/dsh/dsh-queue-migration.ts",
      "if (!copy || originalDshQueueOwner(db, target, row.requestId, copy.id) !== row.deviceId)",
    ],
  ],
  "migration.prepare": [
    [
      "agents/claude/claude-host-state.ts",
      "const frozenProof = target && freezeQueuedProof(database, item, target);",
    ],
    [
      "sessions/personal-queue-attempt-facts.ts",
      "if (!reclaimedDshQueueOriginVerified(db, work, item, scope)) return false;",
    ],
    [
      "sessions/serial-queue-dispatch.ts",
      "if (scope && !unusedSerialAttempt(database, state, item, scope))",
    ],
  ],
  "migration.dispatch": [
    ["sessions/serial-session-queue.ts", "markDispatch();"],
    [
      "sessions/personal-queue-attempt-facts.ts",
      "if (!reclaimedDshQueueOriginVerified(db, work, item, scope)) return false;",
    ],
    [
      "sessions/queue-store-commit.ts",
      "const schedule = consumeQueueSchedulePermit(database, scope, before, intent);",
    ],
  ],
  "migration.settle": [
    [
      "sessions/personal-queue-attempt-facts.ts",
      "if (!reclaimedDshQueueOriginVerified(db, work, item, scope)) return false;",
    ],
    [
      "sessions/serial-queue-dispatch.ts",
      'H: serialQueueItemMayAdvance(database, state.work, item, target) ? "P" : "X",',
    ],
  ],
  "migration.legacy-original": [
    [
      "sessions/dsh-queue-origin.ts",
      "migrationSignature(row.nativeItemId, row.requestId, item.input as unknown[]) !== row.signature",
    ],
  ],
  "migration.withdraw": [
    [
      "sessions/worker-queue-withdrawal.ts",
      "if (!serialPersonalQueueIsVerified(database, state.work, item, scope, facts)) continue;",
    ],
    ["sessions/worker-queue-withdrawal.ts", "const exactAttempt = (boot: unknown) => {"],
  ],
  "agy.resume-hot": [
    [
      "agents/antigravity/upgrade-work.ts",
      "const blocker = antigravityUpgradeBlocker(host, binding, activeControl, database);",
    ],
  ],
  "agy.resume-cold": [
    [
      "agents/antigravity/session-provider.ts",
      "assertAntigravityOrdinaryAttachment(this.host, binding, identity, send && !passiveRead);",
    ],
  ],
  "agy.history-reattach": [
    [
      "agents/antigravity/shared-history.ts",
      "origin.cliDatabaseIdentity !== version.cliDatabaseIdentity ||",
    ],
    [
      "agents/antigravity/shared-history.ts",
      "if (managedSessionHasUnprovenCommands(database, binding.sessionId, completed))",
    ],
    [
      "agents/antigravity/history-reader.ts",
      "if (before?.scope !== after?.scope) throw sourceChanged();",
    ],
    [
      "agents/antigravity/history-reader.ts",
      "(before && after && cliSourceIdentity(before) !== cliSourceIdentity(after))",
    ],
  ],
  "agy.settings-write": [
    ["agents/antigravity/session-control-executor.ts", "await record.runner.setOptions("],
    ["agents/antigravity/session-control-executor.ts", "assertAntigravityIdleControl("],
    ["agents/antigravity/session-control-executor.ts", "verifyClaimAndSource(database);"],
    [
      "agents/antigravity/session-control-executor.ts",
      "if (current.cliDatabaseIdentity !== record.idleCliVersion.cliDatabaseIdentity) {",
    ],
  ],
  "agy.original-control": [
    [
      "agents/antigravity/antigravity-managed-runner.ts",
      "beforeDispatch?.(true, source ? originalTurn : undefined);",
    ],
  ],
  "agy.original-fixed-rejection": [
    [
      "agents/antigravity/antigravity-managed-runner.ts",
      "beforeDispatch?.(permission.rejectOnce === optionId, source && verifyTarget);",
    ],
  ],
  "report.attempt": [
    [
      "orchestration-registry.ts",
      "(requireProgress && !awaitsProviderResume(lead.reportDeliveries![index]!))",
    ],
  ],
  "report.dispatch": [
    [
      "message-lead-reports.ts",
      'withManagedLedgerReader(dataDir, matchesIntent, "no-wait") !== true',
    ],
    [
      "message-lead-reports.ts",
      "canSend.canCommit?.(database) !== false && matchesIntent(database),",
    ],
  ],
  "report.ordinary-settle": [
    ["orchestration/lead-report-wait.ts", "verify?.(database);"],
    [
      "orchestration-registry.ts",
      "(requireProgress && !awaitsProviderResume(lead.reportDeliveries![index]!))",
    ],
  ],
  "report.agy-settle": [
    [
      "message-lead-reports.ts",
      "!hasAgyReportCustody(database, target, batch, fact, readQueueFact(row.evidence))",
    ],
  ],
  "report.history-replay": [
    ["message-lead-reports.ts", "const verdict = adjudicateAcpReportAttempt("],
    ["message-lead-reports.ts", '(verdict.state === "queued" &&'],
  ],
  "report.history-settle": [
    ["message-lead-reports.ts", 'if (verdict === "unwritten") continue;'],
    ["message-lead-reports.ts", "if (delivery?.operation !== undefined) {"],
  ],
  "report.legacy-reopen": [
    [
      "sessions/provider-policy-work.ts",
      'if (!withdrawn && verdict === "accepted" && evidence?.operation === "send") return false;',
    ],
  ],
  "report.transfer-check": [
    ["message-lead-reports.ts", "if (verifyAcp) {"],
    [
      "message-lead-reports.ts",
      "!isDeepStrictEqual(withManagedLedgerReader(dataDir, inspect), observed)",
    ],
  ],
  "report.transfer-withdraw": [
    ["message-lead-reports.ts", 'if (withdraw) return "unknown";'],
    [
      "orchestration/lead-report-transfer.ts",
      "if (antigravity || this.adapter.isAntigravity?.(target.sessionId)) continue;",
    ],
  ],
  "report.transfer-clear-marker": [
    ["orchestration/lead-report-transfer.ts", "delete report.verifyTarget;"],
    [
      "orchestration/lead-report-transfer.ts",
      "hasHeldReportAttempt(database, target, expected) ||",
    ],
  ],
  "report.transfer-clear-body": [
    [
      "orchestration/lead-report-transfer.ts",
      'if (state === "delivered") reports.splice(index, 1);',
    ],
    [
      "orchestration/lead-report-transfer.ts",
      "hasHeldReportAttempt(database, target, expected) ||",
    ],
  ],
  "report.transfer-wake": [
    ["orchestration/lead-report-transfer.ts", "if (changed) this.ready(sessionId);"],
    [
      "orchestration/lead-report-transfer.ts",
      "hasHeldReportAttempt(database, target, expected) ||",
    ],
  ],
  "report.post-admission-merge": [
    ["message-lead-reports.ts", "verifyAgy || independent || appendAfter || codexAdmission"],
    [
      "sessions/serial-session-queue.ts",
      'if (antigravity && (beforeQueueWithdrawal || (report && request.operation === "queue-update")))',
    ],
  ],
  "report.merge-refusal-append": [
    ["message-lead-reports.ts", 'if (verdict === "unwritten") continue;'],
  ],
  "report.transfer-commit-attempted": [
    [
      "orchestration/lead-report-transfer.ts",
      "const sourceVerified = outcome?.verify?.(database);",
    ],
    [
      "orchestration/lead-report-transfer.ts",
      'if (state === "delivered" && stillOwned) return [];',
    ],
  ],
  "report.transfer-commit-queued": [
    ["orchestration/lead-report-transfer.ts", "if (hasHeldReportAttempt(database, target, batch))"],
  ],
  "report.transfer-first-offer": [
    [
      "message-lead-reports.ts",
      "!transferredReport.owns(database, { sessionId, requestId: baseId }, deviceId, batch)",
    ],
    [
      "message-lead-reports.ts",
      "transferredReport?.owns(database, target, deviceId, batch) !== false &&",
    ],
    ["orchestration/lead-transfer.ts", "receipt.fingerprint === handoff.fingerprint &&"],
    ["message-lead-reports.ts", 'if (fact === "unwritten") return fact;'],
    ["orchestration-registry.ts", "retryUnclaimed: unclaimedRoot,"],
  ],
  "report.defer": [["orchestration-registry.ts", "if (!awaitsProviderResume(waiting)) return;"]],
};

export function resolveConsumerLocations(edges, readSource) {
  const sources = new Map();
  const ids = new Set(edges.map(({ id }) => id));
  const extra = Object.keys(locations).filter((id) => !ids.has(id));
  if (extra.length) throw new Error(`Unregistered evidence locations: ${extra.join(", ")}`);
  return edges.map((edge) => {
    const sites = locations[edge.id];
    if (!sites?.length) throw new Error(`Missing implementation location: ${edge.id}`);
    const implementation = sites.map(([path, statement]) => {
      const file = `packages/backend/src/${path}`;
      if (!sources.has(file)) sources.set(file, readSource(file).split(/\r?\n/));
      const matches = sources
        .get(file)
        .flatMap((line, index) => (line.trim() === statement ? [index + 1] : []));
      if (matches.length !== 1)
        throw new Error(`${edge.id}: ${file}: ${statement} has ${matches.length} matches`);
      return { file, line: matches[0], statement };
    });
    return { ...edge, implementation };
  });
}
