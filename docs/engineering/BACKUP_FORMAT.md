# Daily Ledger — Backup Format & Safety Contract

**Phase 3-0** · **Last Updated:** 2026-12-16

This document is the authoritative, human-readable contract for Daily Ledger
backups. The machine-readable source of truth is
[`server/services/backupFormat.js`](../../server/services/backupFormat.js) — a
read of this document and that module must agree.

## 1. Why this exists

Before Phase 3-0 there were **two divergent backup formats**: the server exported
`version: '2.0'` (`Transaction`/`Account`/`Tool`, non-deleted only), while the
client built a local `version: '3.0'` payload. Neither shape was versioned,
checksummed, or complete, and the UI claimed the file was "encrypted" when it was
not. This contract replaces both with **one** envelope.

## 2. The envelope

A backup is a single JSON object:

```jsonc
{
  "format": "daily-ledger-backup",      // fixed discriminator
  "schemaVersion": 1,                    // integer, see §4
  "snapshotId": "<uuid v4>",             // unique per export
  "exportedAt": "2026-12-16T09:00:00.000Z", // ISO-8601 snapshot time
  "source": "server",                    // "server" | "local"
  "userId": "<owner id>",
  "userEmail": "<email>",
  "counts": { "transactions": 2, "accounts": 1, "...": 0 }, // manifest counts
  "excluded": {
    "collections": ["users", "users.passwordHash", "users.sessions",
                    "users.refreshTokens", "users.previousRefreshToken",
                    "users.refreshToken", "users.inviteToken",
                    "vaultEncryptionKeys"],
    "note": "Credentials ... and vault encryption keys are never exported."
  },
  "manifest": {
    "algorithm": "sha256",
    "canonicalization": "json-sorted-keys-v1",
    "checksum": "<sha256 hex>"
  },

  // Data (top-level arrays). transactions/accounts/tools keep their historic
  // names so the existing import path keeps working.
  "transactions": [ ... ],
  "accounts": [ ... ],
  "tools": [ ... ],
  "balanceLedger": [ ... ],
  "deviceSyncState": [ ... ],
  "uploadReceipts": [ ... ],
  "legacySnapshotWrites": [ ... ]
}
```

### Collections included

| Collection | Why it is required |
| --- | --- |
| `transactions` | Source of financial events. **Includes soft-deleted (tombstone) rows** so a restore can reproduce deletions. |
| `accounts` | Balances and `balanceMode`/`openingBalance`/`ledgerCutoverAt`/`ledgerSeq`/`revision` — required to reconcile a `ledger_derived` balance. |
| `tools` | Savings goals, debts, repayments, bills, budgets, vault items (ciphertext only). |
| `balanceLedger` | Immutable audit ledger; without it `ledger_derived` balances cannot be reproduced. |
| `deviceSyncState` | Per-device sync cursor/ack state (recovery context). |
| `uploadReceipts` | Idempotency receipts for acknowledged uploads. |
| `legacySnapshotWrites` | Durable record of refused/parked balance snapshots (never auto-resolved). |

### Collections/fields excluded (always)

- The entire `users` document and every credential field on it:
  `passwordHash`, `sessions`, `refreshTokens`, `previousRefreshToken`,
  `refreshToken`, `refreshTokenUpdatedAt`, `inviteToken`.
- **Vault encryption keys.** Vault items are stored as client-side AES-256-GCM
  ciphertext (`client/src/utils/cryptoVault.js`); the key never leaves the device
  and is never persisted server-side. A backup therefore contains **opaque
  ciphertext only** — restoring vault items without the original key is
  impossible by design.
- Note: `transactions[].receiptImage` (inline base64) **is** user data and **is**
  included. It is sensitive PII and must be stored securely.

## 3. Integrity — SHA-256 checksum

`manifest.checksum` is the **SHA-256 (hex)** of the **canonical JSON** of the
envelope **with `manifest` removed** (so the checksum can never depend on
itself).

Canonicalization is `json-sorted-keys-v1`:

1. Round-trip the value through JSON so it is exactly what a consumer reads from
   the file (a `Date` becomes an ISO string, an `ObjectId` becomes a hex string).
2. Recursively sort every object's keys; **preserve array order** (record order
   is significant).
3. `JSON.stringify`.

Because `counts` and the `checksum` cover the whole payload, **any** truncation
or mutation (including a size-induced truncation) makes verification fail rather
than pass silently. `verifyBackupEnvelope()` returns
`{ valid: false, reason }` — it never throws, so a restore can fail closed.

## 4. Compatibility rules

- `format` MUST equal `daily-ledger-backup`.
- `schemaVersion` is a **monotonically increasing integer**. A reader MUST refuse
  a version it does not understand.
  - Adding an **optional** top-level collection is backwards compatible and does
    **not** bump the version.
  - Changing the **meaning or type** of an existing field, or making a new field
    **required**, **does** bump the version.
- `counts` and `manifest.checksum` are advisory to a reader: a mismatch means the
  file is damaged and the restore MUST refuse it rather than proceed partially.
- A backup created by any Phase 3+ client/server is interchangeable; the historic
  `version: '2.0'`/`'3.0'` strings are retired.

## 5. Non-destructive restore principles

Declared here (enforced in Phase 3B — **not** implemented in 3-0/3A):

1. **Merge is the default.** A wholesale replace is opt-in and MUST be preceded
   by an automatic safety snapshot of the current data.
2. A restore MUST NOT fabricate deletions or resolve parked/pending records
   (`LegacySnapshotWrite`, `pre_cutover_pending_review`). Tombstones in the
   backup are data, not instructions.
3. A restore MUST NOT write a `BalanceLedger`/`Account.balance` pair that is
   internally inconsistent.
4. Any failure during a restore MUST leave the pre-restore state recoverable.

## 6. Operational guarantees (Phase 3A)

- **Snapshot consistency:** the server export reads all collections inside a
  single `snapshot`-read-concern session (falling back to plain reads on a
  standalone server), so it cannot capture a mixture of incompatible financial
  states.
- **No server-side retention:** the file is generated on demand and streamed to
  the client. Nothing is written to disk or object storage, so no uploaded
  backup file is retained.
- **No artificial size cap on export:** the export never paginates or truncates.
  (The inbound 5 MB `express.json` limit affects the **import** path and is
  addressed in Phase 3B.)
