// Mutation witness status for the integrated transition-authority tree.
// `remeasured` entries were run against the current source tree. The historical
// recipe remains in evidence-consumer-mutations.mjs for audit provenance.
export const currentMutationWitnesses = {
  "private.admit": { status: "remeasured", probe: "admit-root", result: "caught" },
  "private.migration": { status: "remeasured", probe: "migration-atomic", result: "caught" },
  "private.settle": { status: "remeasured", probe: "private-settlement-edition", result: "caught" },
  "private.renumber": {
    status: "remeasured",
    probe: "dispatch-predecessor-commitment",
    result: "caught",
  },
  "queue.admit": { status: "remeasured", probe: "admit-root", result: "caught" },
  "queue.publish": { status: "remeasured", probe: "actual-dispatch-mark", result: "caught" },
  "queue.prepare": {
    status: "inapplicable-after-structure-change",
    rationale:
      "旧的 serial-dispatch revision 分支已在 transitionAuthority 重构中移除，当前源文件不存在该变异锚点；该边由统一许可对象测试替代。",
    substitute: "report-transition-authority.test.ts: object-bound permit consumption",
  },
  "queue.edit": { status: "remeasured", probe: "edit-chain", result: "caught" },
  "queue.reorder": { status: "remeasured", probe: "edit-chain", result: "caught" },
  "queue.dispatch": { status: "remeasured", probe: "actual-dispatch-mark", result: "caught" },
  "queue.settle": { status: "remeasured", probe: "private-settlement-edition", result: "caught" },
  "queue.withdraw": { status: "remeasured", probe: "withdrawal", result: "caught" },
  "queue.clean-attachments": { status: "remeasured", probe: "legacy-withdrawal", result: "caught" },
  "queue.legacy-withdrawal": { status: "remeasured", probe: "legacy-withdrawal", result: "caught" },
  "queue.resume": {
    status: "remeasured",
    probe: "no-legacy-rotation-on-activation",
    result: "caught",
  },
  "queue.release-permit": {
    status: "remeasured",
    probe: "private-settlement-edition",
    result: "caught",
  },
  "queue.restore-report": {
    status: "remeasured",
    probe: "report-resurrect-accepted-update",
    result: "caught",
  },
  "queue.refusal-without-claim": {
    status: "remeasured",
    probe: "private-refusal-unlinked",
    result: "caught",
  },
  "migration.cut": { status: "remeasured", probe: "migration-atomic", result: "caught" },
  "migration.publish": { status: "remeasured", probe: "migration-atomic", result: "caught" },
  "migration.prepare": {
    status: "remeasured",
    probe: "migration-unowned-original",
    result: "caught",
  },
  "migration.settle": {
    status: "remeasured",
    probe: "private-settlement-edition",
    result: "caught",
  },
  "agy.resume-cold": { status: "remeasured", probe: "agy-cold-generation", result: "caught" },
  "agy.history-reattach": { status: "remeasured", probe: "agy-history-source", result: "caught" },
  "agy.settings-write": {
    status: "remeasured",
    probe: "settings-first-only-source",
    result: "caught",
  },
  "report.transfer-withdraw": { status: "remeasured", probe: "R10", result: "caught" },
  "report.transfer-clear-marker": {
    status: "remeasured",
    probe: "report-first-clear-marker",
    result: "caught",
  },
  "report.transfer-clear-body": {
    status: "remeasured",
    probe: "report-first-settle-write",
    result: "caught",
  },
  "report.transfer-commit-attempted": {
    status: "remeasured",
    probe: "s10-late-held-attempted-verify",
    result: "caught",
  },
  "report.transfer-commit-queued": {
    status: "remeasured",
    probe: "s10-late-held-enumerated",
    result: "caught",
  },
};

export const inapplicableMutationWitnesses = Object.fromEntries(
  Object.entries(currentMutationWitnesses).filter(
    ([, value]) => value.status === "inapplicable-after-structure-change",
  ),
);
