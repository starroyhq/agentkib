# M1 Worker withdrawal receipt delivery

## Scope

`withdrawWorkerQueue` no longer updates `managed_commands` through a direct SQL statement. It builds object-bound origin and prepared-attempt receipt proposals, validates the persisted claim identity and refusal shape, and passes both proposals to `beginQueueStoreCommit`. The queue state and all receipt rows are written through the same managed transaction.

The origin receipt retains its original queue-add evidence. A prepared attempt retains its own evidence and request identity. Missing or mismatched evidence rejects the whole withdrawal without changing the queue or receipt rows. DSH migrated receipts keep their existing compatibility shape while still requiring the same request, session, device, fingerprint, and refusal binding.

## Verification

- `serial-queue-delegation-evidence.test.ts`: 53/53, including real withdrawal rollback and two receipt-permit consumption.
- `dsh-queue-migration.test.ts`: 133/133.
- `serial-session-queue.test.ts`: 912/912 (included in the combined run).
- Combined targeted run: 1,098/1,098.
- Mutation: replacing the production `finishControlReceiptInTransaction(..., "withdrawal")` call with a no-op makes the real withdrawal permit-consumption test fail, 0/1 expected receipts.
- Root `pnpm typecheck`: passed.
- `oxfmt --check` on backend and touched fixtures: passed.
- `node scripts/check-architecture.mjs --base origin/main`: passed.
- Transition write-port audit: 204 total, 0 missing, 0 stale, 0 missing permit paths.
