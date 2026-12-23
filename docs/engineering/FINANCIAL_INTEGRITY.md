# Daily Ledger — Financial Integrity & Ledger Invariants

**Last Updated:** 2026-12-14

## Core Principles
1. **Server-Authoritative Balances (Target Architecture):** `ledger_derived` accounts derive `balance` exclusively from `cutoverOpeningBalance + sum(BalanceLedger.delta)`. Legacy client `accounts/sync` snapshots must never overwrite `ledger_derived` or `quarantined` balances.
2. **No Double-Counting:** Historical transactions stamped `historical_baseline` at cutover never generate `BalanceLedger` deltas.
3. **Atomic Multi-Document Operations:** `Transaction`, `BalanceLedger`, `UploadReceipt`, and `Account` updates execute inside `session.withTransaction()` on the MongoDB Replica Set.
4. **Optimistic Concurrency & Tombstones:** Edits/deletes use server-enforced `revision` / `expectedRevision` (`409 REVISION_CONFLICT`, `409 TOMBSTONE_FINAL`), never client-timestamp LWW.
5. **No Silent Data Loss:** Pending `syncQueue` items and `pre_cutover_pending_review` transactions are never silently discarded on logout, account switch, or `503 MAINTENANCE_READ_ONLY`.
6. **Quarantine on Ambiguity:** Accounts with unproven baselines or unresolved offline queues enter `quarantined` mode rather than guessing `cutoverOpeningBalance`.
