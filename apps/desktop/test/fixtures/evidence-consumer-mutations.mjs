// Records are observations from isolated mutations. Historical observations remain
// explicitly historical, and each failure must name a regular registered test.
export const consumerMutations = {
  "private.reopen": {
    stage: "historical",
    log: "ak-1190-private-mutants.Ddvrg4dQ/orphaned-mutant.log",
    file: "serial-session-queue.test.ts",
    title: "reconstructs the current send edition: orphaned event",
    message:
      "AssertionError: expected { accepted: true, …(5) } to match object { accepted: false }",
  },
  "private.prepare": {
    stage: "historical",
    log: "ak-review-r12.VkIAuDiz/mut-dispatch-edition.log",
    file: "serial-session-queue.test.ts",
    title: "checks send dispatch hop 0: edition reopen",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "queue.admit": {
    stage: "historical",
    log: "ak-1190-closure-mut-proposal.log",
    file: "serial-session-queue.test.ts",
    title: "validates the proposed item identifier and original receipt together",
    message:
      "AssertionError: expected { accepted: true, …(6) } to match object { accepted: false, …(1) }",
  },
  "queue.publish": {
    stage: "historical",
    log: "ak-1190-r10-audit-more.i3dhihq8/read-candidate-disregard-origin.log",
    file: "serial-session-queue.test.ts",
    title: "does not publish or claim a pending ID that already has a command receipt",
    message: "AssertionError: expected [ { …(8) } ] to match object [ { next: null } ]",
  },
  "queue.claim": {
    stage: "historical",
    log: "ak-1190-closure-mut-claim-permit.log",
    file: "serial-session-queue.test.ts",
    title: "rechecks the permit at before registration after binding change",
    message: "AssertionError: expected 'prepared' to be undefined // Object.is equality",
  },
  "queue.prepare": {
    stage: "historical",
    log: "ak-1190-r10-audit-more.z2uxahv_/prepare-disregard-origin.log",
    file: "antigravity-shared-worker-host.test.ts",
    title: "queue lineage successor send / reject twice / historical fork without role",
    message: "AssertionError: expected '<fixture-id>' to be undefined",
  },
  "queue.edit": {
    stage: "historical",
    log: "ak-1190-r10-consumers.x5ohqhzh/edit-withdraw-ignore-ownership.log",
    file: "serial-session-queue.test.ts",
    title: "checks three-item transitions peer uses tail attempt / claimed=false / edit",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "queue.reorder": {
    stage: "historical",
    log: "ak-1190-r10-consumers.x5ohqhzh/reorder-ignore-ownership.log",
    file: "serial-session-queue.test.ts",
    title: "checks three-item transitions peer uses tail attempt / claimed=false / reorder",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "queue.settle": {
    stage: "historical",
    log: "ak-1190-r10-consumers.5sdcsph3/settlement-ignore-claim-scope.log",
    file: "serial-session-queue.test.ts",
    title: "marked / accepted / accepted / other-generation",
    message:
      'AssertionError: {"phase":"marked","immediate":"accepted","stored":"accepted","fact":"other-generation"}: expected true to be false // Object.is equality',
  },
  "queue.clear-body": {
    stage: "historical",
    log: "ak-1190-terminal-mut-settlement-source.log",
    file: "antigravity-shared-worker-host.test.ts",
    title: "Decision callback other physical source",
    message:
      "AssertionError: expected [ true, true, false, true, true ] to deeply equal [ false, true, true, false, false ]",
  },
  "queue.withdraw": {
    stage: "historical",
    log: "ak-1190-terminal-mut-withdraw-scope-recompute.log",
    file: "serial-session-queue.test.ts",
    title:
      "withdraws a delegated queue row only after resolving both sources (claim with mismatched input)",
    message: "AssertionError: expected [ { …(13) } ] to deeply equal [ { …(12) } ]",
  },
  "queue.clean-attachments": {
    stage: "historical",
    log: "ak-1190-r10-consumers.c6b0jb3k/attachments-final-mutation.log",
    file: "antigravity-shared-worker-host.test.ts",
    title: "checks send attachment custody after withdraw with wrong reverse origin",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "queue.legacy-withdrawal": {
    stage: "historical",
    log: "ak-1190-r10-consumers.c6b0jb3k/attachments-final-mutation.log",
    file: "antigravity-shared-worker-host.test.ts",
    title: "checks send attachment custody after withdraw with wrong reverse origin",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "queue.resume": {
    stage: "historical",
    log: "ak-1190-r10-consumers.x5ohqhzh/resume-ignore-ownership.log",
    file: "serial-session-queue.test.ts",
    title: "does not let explicit resume erase the missing origin pause evidence",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "queue.release-permit": {
    stage: "historical",
    log: "ak-1190-r10-audit-more.i3dhihq8/release-permit-by-id-alone.log",
    file: "serial-session-queue.test.ts",
    title: "releases only the claimed attempt owned by the expired permit (different attempt)",
    message: "AssertionError: expected [ { …(12) } ] to deeply equal [ { …(12) } ]",
  },
  "queue.restore-report": {
    stage: "historical",
    log: "ak-1190-closure-mut-late-report.log",
    file: "serial-session-queue.test.ts",
    title:
      "keeps the report draft when late denial has unresolved execution (durable contradiction)",
    message:
      "AssertionError: expected { accepted: false, …(3) } to match object { accepted: false, …(1) }",
  },
  "queue.refusal-without-claim": {
    stage: "historical",
    log: "ak-1190-r10-consumers.5sdcsph3/allow-replacement-unproven.log",
    file: "serial-session-queue.test.ts",
    title: "preflight / unwritten / erased / none",
    message: "AssertionError: expected 'pending' to be 'unknown' // Object.is equality",
  },
  "queue.renumber": {
    stage: "historical",
    log: "ak-1190-r10-lineage.bumz22w2/role-before-occupancy.log",
    file: "antigravity-shared-worker-host.test.ts",
    title: "queue lineage successor send / reject twice / historical fork without role",
    message: "AssertionError: expected [] to have a length of 1 but got +0",
  },
  "queue.reopen": {
    stage: "historical",
    log: "ak-1190-rfinal-e8e10-mut-legacy-q.log",
    file: "serial-session-queue.test.ts",
    title:
      "reopens a historical random replacement for replace again without inventing its successor",
    message:
      "AssertionError: expected { accepted: false, …(5) } to match object { accepted: false, …(2) }",
  },
  "migration.cut": {
    stage: "historical",
    log: "ak-1190-e7-mut-no-durable-copy.log",
    file: "dsh-queue-migration.test.ts",
    title: "adjudicates no durable copy before cut and reopens the committed successor",
    message: 'AssertionError: expected "vi.fn()" to be called +0 times, but got 1 times',
  },
  "migration.publish": {
    stage: "historical",
    log: "ak-1190-closure-mut-cut-publication.log",
    file: "dsh-queue-migration.test.ts",
    title: "rechecks the reserved item immediately before and after a native cut",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "migration.prepare": {
    stage: "historical",
    log: "ak-r10-dsh-oracle-missing-exact-receipt-2.log",
    file: "dsh-queue-migration.test.ts",
    title: "binds migrated custody to the current edit (2, lose latest after listing)",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "migration.dispatch": {
    stage: "historical",
    log: "ak-r10-dsh-oracle-missing-exact-receipt-2.log",
    file: "dsh-queue-migration.test.ts",
    title: "binds migrated custody to the current edit (2, lose latest before write)",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "migration.settle": {
    stage: "historical",
    log: "ak-r10-dsh-oracle-missing-exact-receipt-2.log",
    file: "dsh-queue-migration.test.ts",
    title: "binds migrated custody to the current edit (2, lose latest after write)",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "agy.resume-hot": {
    stage: "historical",
    log: "ak-1190-r10-consumers.x5ohqhzh/agy-ignore-admission.log",
    file: "antigravity-shared-worker-host.test.ts",
    title: "admission closure for resident-send with other source, current generation and resident",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "agy.resume-cold": {
    stage: "historical",
    log: "ak-1190-closure-agy-mut-generation.log",
    file: "antigravity-shared-worker-host.test.ts",
    title: "admission closure for cold-send with bound source, previous generation and resident",
    message: "AssertionError: expected [] to have a length of 1 but got +0",
  },
  "agy.history-reattach": {
    stage: "historical",
    log: "ak-1190-closure-agy-mut-physical-source.log",
    file: "antigravity-shared-worker-host.test.ts",
    title:
      "admission closure for cold-history with other source, current generation and business-completed",
    message: "AssertionError: expected [] to have a length of 1 but got +0",
  },
  "agy.original-control": {
    stage: "historical",
    log: "ak-1190-r10-consumers.c6b0jb3k/original-stop-ignore-authority.log",
    file: "antigravity-shared-worker-host.test.ts",
    title: "AGY original turn: stop writes nothing when authority revoked",
    message:
      "AssertionError: expected { accepted: true, …(4) } to match object { accepted: false, …(2) }",
  },
  "agy.original-fixed-rejection": {
    stage: "historical",
    log: "ak-1190-r10-consumers.c6b0jb3k/original-approval-ignore-authority.log",
    file: "antigravity-shared-worker-host.test.ts",
    title: "AGY original turn: reject writes nothing when authority revoked",
    message:
      "AssertionError: expected { accepted: true, …(4) } to match object { accepted: false, …(2) }",
  },
  "report.attempt": {
    stage: "historical",
    log: "ak-1190-s7.lEzotX/s7-mutation.log",
    file: "lead-report-evidence.test.ts",
    title: "uses the current ordinary report evidence when held before attempt",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "report.ordinary-settle": {
    stage: "historical",
    log: "ak-1190-s7.lEzotX/s7-mutation.log",
    file: "lead-report-evidence.test.ts",
    title: "uses the current ordinary report evidence when held before settlement",
    message: "AssertionError: expected 'changed' to be undefined",
  },
  "report.history-settle": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.8yf6wi93/report-resurrect-accepted-update.json",
    file: "provider-policy.test.ts",
    title: "AGY report scope reads legacy edit without withdrawing or waking",
    message: 'Error: promise resolved "true" instead of rejecting',
  },
  "report.legacy-reopen": {
    stage: "historical",
    log: "ak-1190-r10-e17a-mut-degenerate.log",
    file: "provider-policy.test.ts",
    title:
      "AGY legacy report transition preserves only unverified scope after re-initialization: legacy revision missing",
    message: "AssertionError: expected [] to deeply equal [ { …(4) } ]",
  },
  "report.transfer-withdraw": {
    stage: "historical",
    log: "ak-review-r12.VkIAuDiz/mut-R10.log",
    file: "orchestration-lead-transfer.test.ts",
    title:
      "never withdraws or wakes a fenced AGY report after reopening, while an independent one can proceed",
    message:
      "AssertionError: expected [ { …(2) }, { …(2) } ] to deeply equal [ { …(4) }, { …(2) } ]",
  },
  "report.transfer-wake": {
    stage: "historical",
    log: "ak-review-r12.VkIAuDiz/mut-R11.log",
    file: "provider-policy.test.ts",
    title: "AGY report scope reads legacy withdrawal without withdrawing or waking",
    message: "AssertionError: expected 'clear' to be 'unknown' // Object.is equality",
  },
  "report.post-admission-merge": {
    stage: "historical",
    log: "ak-review-r12.VkIAuDiz/mut-R04.log",
    file: "provider-policy.test.ts",
    title: "AGY report scope delivers independent new reports: ordinary",
    message:
      'AssertionError: promise rejected "Error: control-outcome-unconfirmed" instead of resolving',
  },
  "report.transfer-commit-attempted": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.c74ns6dn/s10-late-held-attempted-verify.json",
    file: "orchestration-lead-transfer.test.ts",
    title: "revalidates the first AGY transfer commit for an already attempted report",
    message: "AssertionError: expected [] to deeply equal [ ObjectContaining{…} ]",
  },
  "report.transfer-commit-queued": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.skoxtsvx/s10-late-held-enumerated.json",
    file: "orchestration-lead-transfer.test.ts",
    title:
      "revalidates the first AGY transfer commit for an enumerated report with a newly added hard hold",
    message: "AssertionError: expected [Function transfer] to throw an error",
  },
  "report.defer": {
    stage: "historical",
    log: "ak-review-r12.VkIAuDiz/mut-S9.log",
    file: "provider-policy.test.ts",
    title: "stores ordinary report delay and cannot overwrite a hard hold",
    message: "AssertionError: expected false to be true // Object.is equality",
  },
  "private.withdraw": {
    stage: "historical",
    log: "ak-1190-private-mutants.Ddvrg4dQ/withdrawal.log",
    file: "serial-session-queue.test.ts",
    title: "keeps a withdrawn queue-add one-way when its pre-withdrawal row reappears",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "private.admit": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.6yryuaws/admit-root.json",
    file: "serial-session-queue.test.ts",
    title: "reconstructs the current send edition: current",
    message:
      "AssertionError: expected { accepted: false, …(6) } to match object { accepted: true, …(1) }",
  },
  "private.migration": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.6yryuaws/migration-atomic.json",
    file: "dsh-queue-migration.test.ts",
    title: "rolls back the migration root and custody when the tail write fails",
    message: "AssertionError: expected [Function] to throw an error",
  },
  "private.dispatch-claim": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.6yryuaws/claim-unlinked.json",
    file: "serial-session-queue.test.ts",
    title: "withholds native handoff when the queue-add dispatch tail cannot commit",
    message: "AssertionError: expected { …(9) } to be undefined",
  },
  "queue.legacy-envelope": {
    stage: "this-round",
    log: "ak-1190-r13-mut/no-legacy-rotation-on-activation.log",
    file: "serial-session-queue.test.ts",
    title: "Decision Legacy plain",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "migration.legacy-original": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.6yryuaws/migration-unowned-original.json",
    file: "dsh-queue-migration.test.ts",
    title: "binds migrated custody to the current edit (0, reorder attachments)",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "report.dispatch": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.6yryuaws/report-sent-affiliation.json",
    file: "provider-policy.test.ts",
    title: "does not offer the AGY prompt when the staged report proof is lost before the write",
    message:
      'AssertionError: expected "vi.fn()" to not be called at all, but actually been called 1 times',
  },
  "private.edit": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.2xtci6f3/edit-chain.json",
    file: "serial-session-queue.test.ts",
    title: "reconstructs the current queue-add edition: current",
    message:
      "AssertionError: expected { accepted: false, …(6) } to match object { accepted: true, …(1) }",
  },
  "private.migration-reopen": {
    stage: "this-round",
    log: "ak-1190-r13-mut/missing-migration-cut.log",
    file: "dsh-queue-migration.test.ts",
    title: "binds migrated custody to the current edit (0, lose cut and queue migration marker)",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "private.dispatch-handoff": {
    stage: "this-round",
    log: "ak-1190-r13-mut/dispatch-predecessor-commitment.log",
    file: "serial-session-queue.test.ts",
    title: "seals antigravity's first upgraded attempt: fingerprint after ticket",
    message: "AssertionError: expected true to be false // Object.is equality",
  },
  "private.settle": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.23rwzdx2/private-settlement-edition.json",
    file: "serial-session-queue.test.ts",
    title: "checks queue-add dispatch hop 2: fingerprint after write",
    message: "AssertionError: expected '' to be 'Final' // Object.is equality",
  },
  "private.renumber": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.23rwzdx2/private-refusal-unlinked.json",
    file: "serial-session-queue.test.ts",
    title: "replaces a pre-claim refusal only when the provider attests the actual attempt",
    message: "AssertionError: expected { …(2) } to match object { …(2) }",
  },
  "private.retain": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.2xtci6f3/retain-private-always.json",
    file: "serial-session-queue.test.ts",
    title: "keeps version and withdrawal evidence after pruning large receipt fields",
    message: "AssertionError: expected { …(2) } to deeply equal { …(2) }",
  },
  "queue.replay": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.23rwzdx2/replay-remove-proof.json",
    file: "serial-session-queue.test.ts",
    title: "replays queue refusals from SQLite after a restart makes the operations valid",
    message: 'Error: promise resolved "{ accepted: false, …(7) }" instead of rejecting',
  },
  "migration.withdraw": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.23rwzdx2/migration-delete-check.json",
    file: "dsh-queue-migration.test.ts",
    title:
      "withdraws a migrated Worker item only with current custody and original authority (late refusal)",
    message: "AssertionError: expected { …(14) } to deeply equal { …(13) }",
  },
  "report.agy-settle": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.23rwzdx2/report-settled-custody.json",
    file: "provider-policy.test.ts",
    title: "settles an AGY queued report only with complete custody: live queueProofV1",
    message: "Error: promise resolved \"'delivered'\" instead of rejecting",
  },
  "report.history-replay": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.23rwzdx2/report-replayed-custody.json",
    file: "provider-policy.test.ts",
    title: "settles an AGY queued report only with complete custody: reopened queueProofV1",
    message: "Error: promise resolved \"'delivered'\" instead of rejecting",
  },
  "report.transfer-check": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.23rwzdx2/report-transfer-observation.json",
    file: "provider-policy.test.ts",
    title: "AGY report scope reads single without withdrawing or waking",
    message: "AssertionError: expected 'unknown' to be 'withdrawable' // Object.is equality",
  },
  "queue.legacy-acp-admission": {
    stage: "this-round",
    log: "ak-1190-r13-mut/released-acp-encoding.log",
    file: "serial-session-queue.test.ts",
    title: "honors released antigravity admission without restoring a withdrawn intention",
    message: "AssertionError: unchanged: expected false to be true // Object.is equality",
  },
  "queue.legacy-text-withdrawal": {
    stage: "this-round",
    log: "ak-1190-r13-mut/withdrawal-reverse.log",
    file: "serial-session-queue.test.ts",
    title: "honors released deepseek-harness admission without restoring a withdrawn intention",
    message: "AssertionError: withdrawn: expected true to be false // Object.is equality",
  },
  "queue.dispatch": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.8df75ady/actual-dispatch-mark.json",
    file: "serial-session-queue.test.ts",
    title: "settles the positive preflight through a real permit and command transaction",
    message: "AssertionError: expected 'Retain until confirmed' to be '' // Object.is equality",
  },
  "agy.settings-write": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.2um_0j38/settings-first-only-source.json",
    file: "antigravity-shared-worker-host.test.ts",
    title: "settles settings cleanup and its receipt: replacement before the next option",
    message: 'AssertionError: expected "closeShared" to be called once, but got 0 times',
  },
  "report.transfer-clear-marker": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.8df75ady/report-first-clear-marker.json",
    file: "provider-policy.test.ts",
    title: "AGY report transfer transition clear / same",
    message: "AssertionError: expected [ { …(3) } ] to deeply equal [ { …(2) } ]",
  },
  "report.transfer-clear-body": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.8df75ady/report-first-settle-write.json",
    file: "provider-policy.test.ts",
    title: "AGY report transfer transition delivered / same",
    message: "AssertionError: expected [ { …(3) } ] to deeply equal []",
  },
  "report.merge-refusal-append": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.8yf6wi93/report-resurrect-refused-update.json",
    file: "provider-policy.test.ts",
    title: "AGY report scope reads legacy update refused without withdrawing or waking",
    message: 'Error: promise resolved "false" instead of rejecting',
  },
  "report.transfer-first-offer": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.8yf6wi93/report-handoff-current-loss.json",
    file: "orchestration-lead-transfer.test.ts",
    title:
      "delivers a transferred unattempted AGY report only with its handoff: lost before queue commit",
    message: "AssertionError: expected [ { …(8) } ] to have a length of +0 but got 1",
  },
  "queue.reserve-numbers": {
    stage: "this-round",
    log: "ak-1190-r12-audit-variants.8yf6wi93/queue-retained-numbers.json",
    file: "queue-evidence-ownership.test.ts",
    title: "withholds a withdrawn command number when only its root tail still exists",
    message: "AssertionError: expected false to be true // Object.is equality",
  },
};

export function addConsumerMutationRecords(edges, report) {
  return edges.map((edge) => {
    const mutation = consumerMutations[edge.id];
    if (!mutation) throw new Error(`Missing evidence mutation record: ${edge.id}`);
    const runs = report.testResults
      .filter(({ name }) => name.replaceAll("\\", "/").endsWith(`/test/${mutation.file}`))
      .flatMap(({ assertionResults }) =>
        assertionResults.filter(({ title }) => title === mutation.title),
      );
    if (runs.length !== 1 || runs[0].status !== "passed")
      throw new Error(`${edge.id}: mutation witness did not pass on the unmodified implementation`);
    return { ...edge, mutation };
  });
}
