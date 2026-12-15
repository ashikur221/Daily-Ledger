# Daily Ledger — Agent Handover

**Project:** Daily Ledger — offline-first personal finance platform
**Vision:** *"Build for today. Design for generations."*
**File role:** Single source of truth for agent-to-agent operational continuity. Read this before doing any work.

> **Fact labels used below**
> - **VERIFIED** — confirmed by direct inspection in this session (git, files, tests, CI API).
> - **HISTORICAL** — recorded in project documentation; not independently re-verified in this session.
> - **UNVERIFIED** — reported but not confirmed; must be re-checked before it is trusted.

---

## 0. Permanent Protocol — Read This First

Every coding agent **MUST** update this file after any meaningful work, and **before** switching agents, handing over, or stopping work. An update must:

1. Refresh the **Last Update** section (Section 11) with timestamp, timezone, and the updating agent.
2. Move any item between **VERIFIED / HISTORICAL / UNVERIFIED** based only on evidence the agent actually gathered.
3. Record the exact current `git` **branch**, **HEAD**, and **working-tree** state (Section 3).
4. Record the **last verified test result** and the **exact result of any command run** (Section 8).
5. Update the **Exact Next Recommended Action** (Section 9).
6. Never claim an unresolved issue is fixed. Never mark an item `ACCEPTED`, `MERGED`, or `DEPLOYED` without explicit owner approval recorded here.

**Never** merge, deploy, migrate, or mutate production data without separate, explicit owner approval (Section 10).

---

## 1. Project Identity and Vision

- **Product:** Daily Ledger — an offline-first personal finance platform. [HISTORICAL]
- **Vision:** *"Build for today. Design for generations."* [HISTORICAL]
- **Tech stack:** [HISTORICAL]
  - Frontend: React 19, Vite, React Router, Tailwind CSS, Dexie (IndexedDB), Recharts, PWA (Workbox).
  - Backend: Node.js, Express 5, Mongoose 9, MongoDB Atlas 3-node Replica Set.
  - Auth: JWT access tokens + rotating, SHA-256-hashed refresh tokens. Client-side AES-256-GCM Vault.
  - AI: Gemini-backed and deterministic Ledger AI.
- **Production environments:** [HISTORICAL]
  - Frontend (Vercel): https://daily-ledger-theta-lemon.vercel.app
  - Backend (Render): https://daily-ledger-ovy7.onrender.com
  - Repository: https://github.com/ashikur221/Daily-Ledger (public)
- **Permanent priorities (ordered):** [HISTORICAL] (1) Financial data integrity (2) Security & privacy (3) Offline reliability (4) Correct synchronization (5) Backup & recovery (6) Financial calculation correctness (7) Accessibility, performance, maintainability.
- **Roles:** Project owner (`ashikur221`) grants all approvals. ChatGPT = PM / architect / reviewer. Implementation agents execute only explicitly approved scope. The previous primary implementation agent was Antigravity (quota exhausted).

---

## 2. Mandatory Documentation References

Read all of these before working (paths relative to repository root):

- [PROJECT_CONTEXT.md](./PROJECT_CONTEXT.md) — permanent vision, stack, URLs, priorities.
- [CURRENT_STATUS.md](./CURRENT_STATUS.md) — live status snapshot.
- [docs/project/DEVELOPMENT_ROADMAP.md](./docs/project/DEVELOPMENT_ROADMAP.md) — ordered P0 roadmap.
- [docs/project/DOCUMENTATION_GUIDE.md](./docs/project/DOCUMENTATION_GUIDE.md) — doc structure & maintenance rules.
- [docs/engineering/ARCHITECTURE.md](./docs/engineering/ARCHITECTURE.md) — architecture overview.
- [docs/engineering/SECURITY_RULES.md](./docs/engineering/SECURITY_RULES.md) — security rules.
- [docs/engineering/FINANCIAL_INTEGRITY.md](./docs/engineering/FINANCIAL_INTEGRITY.md) — ledger invariants.
- [docs/engineering/RELEASE_POLICY.md](./docs/engineering/RELEASE_POLICY.md) — promotion gates.
- [docs/antigravity/WORKING_AGREEMENT.md](./docs/antigravity/WORKING_AGREEMENT.md) — collaboration & safety rules.

**Important:** As of this handover, `CURRENT_STATUS.md` and `AGENT_HANDOVER.md` are **tracked and committed** (`58cfc48` and the documentation-state-correction commit; see Section 3). Files under `docs/` plus `PROJECT_CONTEXT.md` remain **untracked** in Git (present only in the working tree). See Section 3.

---

## 3. Verified Git and Working-Tree State

All items in this section are **[VERIFIED]** by direct command execution in this session unless noted.

| Item | Value |
| --- | --- |
| Current branch | `fix/p0-batch2b1-local-user-isolation` |
| Actual HEAD | tip of the branch = the **Batch 3 documentation commit** (parent `11ef0b7`; run `git rev-parse HEAD` for the full hash) |
| HEAD lineage (this session) | `bec5584c5704850805d715978a8b6813176a007e` (`bec5584`, Batch 2C Phase 0 **application code**) → `58cfc48be9dfbebd56558e49e4cdaefe14c111d7` (`58cfc48`, first documentation commit) → `e0ee45ef2af9d4e093ba1d34f6e31a6592d3f4be` (`e0ee45e`, documentation-state-correction commit) → `c15e8e10950544fa44872a88f60facd3772cb84b` (`c15e8e1`, **Batch 1 client Dexie/IndexedDB runtime test harness**) → `5167fb30c90693e39f54836d0b24dc6093354397` (`5167fb3`, Batch 1 documentation commit) → `9efcf98` (**Batch 2 application + tests**) → `d1c97d8` (Batch 2 documentation commit) → `11ef0b7` (**Batch 3 account write-path / v2 refusal durability: L1/L3 application + tests**) → Batch 3 documentation commit (tip) |
| Prior application commit | `141541f646e6b778e483c0366d885b8552aef7ec` (`141541f`) — parent of `bec5584` (Batch 2B-2 Remediation) |
| Baseline commit | `648dfd8d257992e292bd2c06d757283faf1c32ab` (`648dfd8`) — parent of `804c5d0` |
| Remote branch | `origin/fix/p0-batch2b1-local-user-isolation` — local and remote **in sync** (`git rev-parse HEAD` = `git rev-parse @{u}`) |
| Rejected baseline branch | `feat/p0-balance-integrity-batch-2b-1` = `648dfd8` — **REJECTED**, left untouched |
| Staged files | none after this documentation commit |
| Modified tracked files | none after this documentation commit |
| Tracked documentation | `AGENT_HANDOVER.md` and `CURRENT_STATUS.md` are **tracked & committed** (`58cfc48` + subsequent corrections) |
| Untracked files | `Daily_Ledger_Development_Roadmap.md`, `PROJECT_CONTEXT.md`, `client/dev-dist/`, `docs/`, `icon-512.ico` |
| Stashes | none |
| Remote | `origin` → https://github.com/ashikur221/Daily-Ledger.git |

**Batch 2B-1A commit contents — `804c5d0` (18 files):** `client/src/context/AuthContext.jsx`, `client/src/db/localDb.js`, `client/src/db/userScope.js` (new), `client/src/pages/{AccountsPage,AiPage,DashboardPage,DepositsPage,LedgerPage,NotificationsPage,ProductivityPage,ReportsPage,SettingsPage,ToolsPage,TransactionsPage}.jsx`, `client/src/services/{accountService,budgetNotificationService}.js` (modified), `client/tests/{batch2b1Isolation,localUserIsolation}.test.js` (modified/new). [VERIFIED]

**Batch 2B-1A hardening commit contents — `e504873` (2 files):** `client/src/db/userScope.js` (removed the offline-verifier identity candidate from `resolvePersistedUserId`; added an explanatory NOTE), `client/tests/localUserIsolation.test.js` (rewrote Test 5 to assert signed-out cold startup resolves to `null`; added Test 6 for successful offline login binding; renumbered to 10 tests). `56 insertions(+), 16 deletions(-)`. [VERIFIED]

**Batch 2B-2 commit contents — `d3cfe4e` (5 files, `+257/−2`):** `server/controllers/syncController.js` (C3: `/sync/pull` returns `revision` for transactions and accounts), `client/src/services/syncService.js` (C3: `pullDeltaChanges` preserves server/base revision instead of resetting to 1; C4: `flushSyncQueue` persists `conflicts` to `syncConflicts`, converges to the server record, and de-queues rejected rows), `server/controllers/transactionController.js` (C7: `updateTransaction`/`deleteTransaction` forward `parseProtocolVersion(req)`), `server/tests/syncContractBatch2B2.test.js` (new, 5 tests), `client/tests/syncContractBatch2B2.test.js` (new, 4 tests). [VERIFIED]

**Batch 2B-2 Remediation commit contents — `141541f` (8 files, `+509/−57`):** `client/src/pages/{DashboardPage,LedgerPage,TransactionsPage}.jsx` (C7: removed the unprotected direct `PUT`/`DELETE /transactions`; every transaction update/delete is routed through the revision-protected `queueSync` → `flushSyncQueue` path with `baseRevision` carried on updates; creates keep the conflict-free immediate `POST /transactions` and capture the returned `revision`), `client/src/services/syncService.js` (C4: `flushSyncQueue` conflict handling is now sequential, de-duplicated by `(userId, entity, localId)`, persists the conflict row first — retaining `localRecord` — replaces the live record second, de-queues last, wraps each conflict in `try/catch`, and guards a missing `serverRecord` by preserving the local edit; adds `getUnresolvedConflicts` / `restoreConflict` / `dismissConflict`, active-user scoped), `client/src/components/SyncConflictBanner.jsx` (new: user-visible inspect/restore/dismiss surface), `client/src/App.jsx` (renders `<SyncConflictBanner />` in the app shell), `client/tests/batch2b2Remediation.test.js` (new, 11 focused regressions), `client/tests/syncContractBatch2B2.test.js` (updated for the de-dupe path). [VERIFIED]

**Batch 2C Phase 0 commit contents — `bec5584` (12 files, `+1192/−145`):** `server/controllers/syncController.js` (F2: `/sync/pull` returns `ledgerStatus` and `synced: false` for a `pre_cutover_pending_review` transaction), `server/controllers/accountController.js` (F3/F4/F6: metadata applied first then only a *differing* non-snapshot balance is refused; v2 refusals surface `BALANCE_NOT_CLIENT_AUTHORITATIVE`; v1 refusals keep `PROTOCOL_UPGRADE_REQUIRED` + `LegacySnapshotWrite` parking; conflicts deduped by `localId`), `server/controllers/transactionController.js` + `server/services/balanceLedgerService.js` (surface `pendingReview` instead of a bare `synced`), `server/models/LegacySnapshotWrite.js` (new: durable parking model), `client/src/pages/{DashboardPage,LedgerPage,TransactionsPage}.jsx` (parked branch keeps the write queued), `client/src/services/syncService.js` (`persistServerRejection`; `pendingReview` treated as a durable rejection), `client/tests/batch2cPhase0QueueRetention.test.js` (new), `client/tests/batch2b2Remediation.test.js` (updated), `server/tests/batch2cPhase0Sync.test.js` (new). [VERIFIED]

**Documentation commit contents — `58cfc48` (2 files, `+405`) + `e0ee45e` docs-state-correction commit:** `CURRENT_STATUS.md` and `AGENT_HANDOVER.md` are now **tracked**. `58cfc48` recorded the Batch 2C Phase 0 WIP status, test results, and limitations. `e0ee45e` fixed stale Git-state claims (HEAD was previously cited as `bec5584` and both docs were listed as untracked), recorded the **`ACCEPT WITH LIMITATIONS`** verdict, and recorded the audit limitations (M1, L1–L5, F5) with the device-side vs server-only recovery distinction. The Batch 1 documentation commit (this change) records the Batch 1 runtime-harness results, limitations, and next action. [VERIFIED]

**Batch 1 commit contents — `c15e8e1` (4 files, `+464/−1`):** `client/tests/harness/setup.mjs` (new — test-only runtime harness: `fake-indexeddb/auto`, minimal browser-global shims for `window`/`CustomEvent`/`localStorage`/`sessionStorage`, and Node 22 `module.registerHooks` hooks that resolve extensionless Vite-style relative specifiers and swap `services/api.js` for an in-process double via `globalThis.__DL_HTTP__`), `client/tests/dbRuntime.test.js` (new — 7 runtime tests), `client/package.json` (added the `fake-indexeddb` devDependency and a `"test": "node --test"` script), `client/package-lock.json`. **Test infrastructure only — no production source changed.** [VERIFIED]

**Batch 2 commit contents — `9efcf98` (5 files, `+298/−19`):** `client/src/services/syncService.js` (**M1**: `persistServerRejection` converges the live record with `synced: false`, was `synced: true`; **L4**: adds `MAX_SYNC_RETRIES`/`nextRetryState` bounded exponential backoff + durable `needsAttention`, a `due` filter skipping `needsAttention`/backoff rows, per-item bounded retry on both the unresolved-success and error paths, the `retryNeedsAttention()` recovery export, and the `{ synced, failed, conflicts, pendingReview, needsAttention }` return shape; `syncTwoWay` forwards the full set), `server/controllers/accountController.js` (**L2**: `syncAccounts` throws `REVISION_CONFLICT` when the revision-guarded `findOneAndUpdate` returns `null`, was `return null`), `client/tests/dbRuntime.test.js` (runtime tests #7 M1 parked write + #8 L4 backoff/exhaustion/recovery), `client/tests/batch2cPhase0QueueRetention.test.js` (bounded-retry source contract), `server/tests/batch2cPhase0Sync.test.js` (runtime L2 revision-race test). [VERIFIED]

**Batch 3 commit contents — `11ef0b7` (4 files, `+199/−36`, parent `d1c97d8`):** `server/controllers/accountController.js` (**L1**: renamed `persistRejectedLegacySnapshot` → `persistRefusedBalanceSnapshot`, generalized to persist a refused balance snapshot for **both** protocol versions via an explicit `reason` parameter; `syncAccounts` now durably parks a **v2** `BALANCE_NOT_CLIENT_AUTHORITATIVE` refusal (previously only `if (protocolVersion < 2)`); **L3**: `updateAccount` replaced the silent `delete updates.balance` with an **atomic refusal** — a differing non-snapshot balance now yields `409 BALANCE_NOT_CLIENT_AUTHORITATIVE` + a durable park and applies **nothing**, while an absent/equal non-snapshot balance is still stripped and applied), `server/models/LegacySnapshotWrite.js` (JSDoc header broadened to describe v1 `PROTOCOL_UPGRADE_REQUIRED` **and** v2 `BALANCE_NOT_CLIENT_AUTHORITATIVE` refusals; model/collection name retained for backward compatibility — **no schema/code change**), `server/tests/batch2cPhase0Sync.test.js` (test #8 F4 updated: the v2 refusal is now asserted to be durably parked with `reason: 'BALANCE_NOT_CLIENT_AUTHORITATIVE'`, `protocolVersion: 2`, `payload.balance: 999999`, `state: 'pending_review'`, `opts.upsert: true`; plus two new **L3** direct-`PUT` tests — differing balance → `409` + durable park + `wrote === false`; equal balance → `200` with `$set.balance === undefined` and `persisted === 0`), `server/tests/balanceIntegrityBatch1.test.js` (the accepted-batch test `3 & 5.` that previously encoded the **old** silent-drop L3 contract was rewritten to the **new** refuse contract: stale-revision `409 REVISION_CONFLICT` preserved, and a differing non-snapshot balance now asserts `409 BALANCE_NOT_CLIENT_AUTHORITATIVE`, `wrote === false`, and one durable park with `payload.balance === 99999`). Only 4 server files changed; **no client source changed** (Batch 3 is server-only). [VERIFIED]

**Working-tree hygiene:** No reset, clean, stash, or overwrite was performed. All changes are additive and scoped to the task; unrelated tracked and untracked files were preserved.

---

## 4. Current Development Task and Acceptance Status

- **Current task — Batch 3** (Account Write-Path Alignment & v2 Refusal Durability — L1/L3). [VERIFIED]
- **Status:** `IMPLEMENTED` / `AWAITING OWNER REVIEW` — commit `11ef0b7` (parent `d1c97d8`, 4 files, `+199/−36`) on `fix/p0-batch2b1-local-user-isolation`; pushed (not merged, not deployed). [VERIFIED]
- **Why:** closes two low-severity audit limitations carried from the Batch 2C Phase 0 verdict without changing any client behavior. **L1** — a v2 `BALANCE_NOT_CLIENT_AUTHORITATIVE` refusal had **no server-side durable record** (only the pushing device's `syncConflicts` row), unlike the v1 `PROTOCOL_UPGRADE_REQUIRED` refusal which was parked in `LegacySnapshotWrite`. **L3** — a direct `PUT /accounts/:localId` with a *differing* non-snapshot balance was **silently dropped** (balance stripped) yet acknowledged `200`. (L3 is unreachable from the current client — no `PUT /accounts` call site exists; the client only does `GET /accounts` and writes through `queueSync` — but the boundary hole is closed anyway.)
- **L1 fix (`server/controllers/accountController.js`):** renamed `persistRejectedLegacySnapshot` → `persistRefusedBalanceSnapshot` and generalized it to persist a refused balance snapshot for **both** protocol versions, taking an explicit `reason`. In `syncAccounts` the `if (balanceRefused)` branch now calls it unconditionally (previously `if (protocolVersion < 2)`), so a v2 refusal is durably parked with `reason: 'BALANCE_NOT_CLIENT_AUTHORITATIVE'` in the same `(userId, localId)` upsert surface as v1. The refusal is still surfaced to the client as a conflict (`code`, `minProtocolVersion: 2`, `serverRevision`, `serverRecord`) and excluded from `synced`.
- **L3 fix (`server/controllers/accountController.js` `updateAccount`):** replaced the silent `delete updates.balance` with an **atomic refusal**. When the target account is `ledger_derived`/`quarantined` and the request supplies a balance that **differs** from the server-authoritative value, the handler now applies **nothing**, durably parks the refused snapshot (via `persistRefusedBalanceSnapshot`, `reason: 'BALANCE_NOT_CLIENT_AUTHORITATIVE'`, `deviceId` from `x-device-id`), and returns `409 { code: 'BALANCE_NOT_CLIENT_AUTHORITATIVE', serverRecord, serverRevision }`. An **absent or equal** non-snapshot balance is still stripped and the remaining metadata applied (`200`). No schema/collection migration was needed (reuses the `LegacySnapshotWrite` model/collection).
- **Tests:** `server/tests/batch2cPhase0Sync.test.js` — test #8 (F4) now asserts the v2 refusal is durably parked (`reason: 'BALANCE_NOT_CLIENT_AUTHORITATIVE'`, `protocolVersion: 2`, `payload.balance: 999999`, `state: 'pending_review'`, `opts.upsert: true`), plus two new L3 direct-`PUT` runtime tests (differing → `409` + durable park + `wrote === false`; equal → `200` + `$set.balance === undefined` + `persisted === 0`). `server/tests/balanceIntegrityBatch1.test.js` — the accepted-batch `3 & 5.` test was rewritten from the old silent-drop contract to the new refuse contract. [VERIFIED]
- **Verified (this session):** client `node --test` → **54 pass / 0 fail**; server pure suites (9 files) → **58 pass / 0 fail** (56 prior + 2 new L3); `node --check server/controllers/accountController.js` → exit 0; `npm run build` → **success**; `npm run lint` → **0 errors** (101 pre-existing warnings). [VERIFIED]
- **Remaining action:** owner/PM review and acceptance. No merge/deploy/migration. [VERIFIED]
- **Prior task — Batch 2** (Sync Outcome Classification & Bounded Retry Safety — M1/L2/L4). [VERIFIED]
- **Status:** `IMPLEMENTED` / `AWAITING OWNER REVIEW` — commit `9efcf98` (parent `5167fb3`, 5 files, `+298/−19`) on `fix/p0-batch2b1-local-user-isolation`; pushed (not merged, not deployed). [VERIFIED]
- **Why:** operationalizes the recorded `ACCEPT WITH LIMITATIONS` findings **M1** (a converged parked/refused write was written `synced: true`), **L2** (the account concurrent-revision `null`-return path under-reported `failed`), and **L4** (an unmatched 200 record stayed queued with no retry cap). Requirement: every write resolves to exactly one outcome — `synced`, `conflicts`, `pendingReview`, or `failed/needsAttention`.
- **M1 fix:** `client/src/services/syncService.js` `persistServerRejection` writes `synced: false` (was `true`) when converging the live record to the authoritative server copy. Ordering preserved: `syncConflicts` persist → live `put` → `syncQueue.delete()` last.
- **L2 fix:** `server/controllers/accountController.js` `syncAccounts` throws `REVISION_CONFLICT` when the revision-guarded `findOneAndUpdate` matches nothing (a concurrent writer won the race), instead of returning `null`. The lost race now increments `failed` (was under-reported); it is **not** surfaced as a durable conflict, so the client keeps the write queued and retries against a fresh revision. (Non-409 throws in `syncTransactions` already incremented `failed`; the residual gap there was the retry cap, addressed by L4.)
- **L4 fix:** `flushSyncQueue` adds `nextRetryState` (exponential backoff `min(1000·2^(n-1), 60000)` ms, bounded by `MAX_SYNC_RETRIES = 5`), a `due` filter that skips `needsAttention`/backoff-window rows, and per-item bounded retry on both the unresolved-success and error paths. After exhaustion the row is durably flagged `needsAttention: true` with `nextAttemptAt: null`; the queue row is **never deleted**. New export `retryNeedsAttention()` (active-user scoped) resets an exhausted row to retryable. `flushSyncQueue` returns `{ synced, failed, conflicts, pendingReview, needsAttention }`; `syncTwoWay` forwards the full set.
- **Tests:** `client/tests/dbRuntime.test.js` — runtime #7 (M1: a parked `PENDING_LEDGER_REVIEW` write converges but stays `synced: false`, is durably recorded as a conflict, and is de-queued) and #8 (L4: backoff honoured, retries capped at 5, durable `needsAttention`, never deleted, recoverable via `retryNeedsAttention`). `server/tests/batch2cPhase0Sync.test.js` — runtime L2 revision-race test (`failed` increments, record excluded from `synced`, no durable conflict). `client/tests/batch2cPhase0QueueRetention.test.js` — bounded-retry source contract. [VERIFIED]
- **Verified (this session):** client `node --test` → **54 pass / 0 fail**; server pure suites (9 files) → **56 pass / 0 fail**; `node --check server/controllers/accountController.js` → exit 0; `npm run build` → **success**; `npm run lint` → **0 errors** (101 pre-existing warnings). [VERIFIED]
- **Remaining action:** owner/PM review and acceptance. No merge/deploy/migration. [VERIFIED]
- **Prior task — Batch 1** (Client Dexie/IndexedDB Runtime Test Harness). **Test infrastructure only — no production behavior change.** [VERIFIED]
- **Status:** `IMPLEMENTED` / `AWAITING OWNER REVIEW` — commit `c15e8e10950544fa44872a88f60facd3772cb84b` (`c15e8e1`, parent `e0ee45e`, 4 files, `+464/−1`) on `fix/p0-batch2b1-local-user-isolation`; pushed (not merged, not deployed). [VERIFIED]
- **Why:** §5 previously recorded that the Dexie/IndexedDB layer (v2→v3 migration, scoped `where('userId')` reads, queue durability, conflict persistence/restore) had **no runtime coverage** — it rested on static source-pattern tests + code review. Batch 1 adds the smallest maintainable harness that executes real IndexedDB operations so those paths are exercised for real.
- **Harness design (no production source touched):** `client/tests/harness/setup.mjs` imports `fake-indexeddb/auto`, shims the browser globals the production modules read (`window`, `CustomEvent`, `localStorage`, `sessionStorage`), and registers Node 22 `module.registerHooks`: a `resolve` hook appends `.js` to extensionless Vite-style relative specifiers (so `localDb.js`/`syncService.js` load unmodified under `node --test`), and a `load` hook returns an in-process api double **only** for the `services/api.js` specifier (driven by `setHttpHandler`/`clearHttpHandler` over `globalThis.__DL_HTTP__`). The runner is the built-in `node --test`; `fake-indexeddb` is the sole new devDependency; a `"test": "node --test"` script was added. [VERIFIED]
- **Runtime tests (`client/tests/dbRuntime.test.js`, 7):** (1) v2→v3 `.upgrade()` — `baseRevision` back-fill from `revision` (`null` when absent) and notification-ownership quarantine; (2) scoped reads exclude another user's / soft-deleted / quarantined rows and fail closed on a null/quarantined identity; (3) `syncQueue` rows survive `close()`/`open()`; (4) a server rejection persists the `syncConflicts` row **before** the queue row is removed, and a forced conflict-persist failure leaves the queue row intact (ordering proof); (5) `restoreConflict` restores the losing local version, rebases `baseRevision` on the current server revision, consumes the conflict and re-queues; (6) cold-start identity binds from persisted state and isolates reads, a lone offline verifier fails closed, and explicit offline sign-in binds exactly its own identity. [VERIFIED]
- **Verified (this session):** full client `node --test` → **52 pass / 0 fail** (45 prior + 7 new, repeatable); `npm run build` → **success**; `npm run lint` → **0 errors** (101 pre-existing warnings). No test depends on MongoDB or a real network service. [VERIFIED]
- **Coverage boundary (distinguish runtime vs static):** **runtime-tested** now = v2→v3 migration, scoped reads, queue durability, conflict persist-before-dequeue ordering, conflict restore/rebase/re-queue, cold-start/offline identity binding. **Still static-only** = the `SyncConflictBanner` UI/DOM and page write routing, the `pullDeltaChanges` F2 field-preservation path, and the real axios interceptors (api is stubbed). **CI-only** = MongoDB-replica/Mongoose behaviour. [VERIFIED]
- **Remaining action:** owner/PM review. No merge/deploy/migration. [VERIFIED]
- **Prior task — Batch 2C Phase 0** (Parked-Write Visibility & Account Balance Authority; remediation of the read-only audit findings F1–F6 on the uncommitted WIP). [VERIFIED]
- **Status:** `ACCEPT WITH LIMITATIONS` — independent final acceptance audit (2026-12-15) re-ran all suites and inspected the full `141541f..58cfc48` diff: **no HIGH findings, no silent-ack or data-loss path in the sync contract; all acceptance criteria met.** **Owner & production acceptance remain `AWAITING OWNER REVIEW`** (not merged, not deployed). Phase 0 **code** commit `bec5584c5704850805d715978a8b6813176a007e` (`bec5584`, parent `141541f`); documentation commit `58cfc48`; both pushed; local HEAD = remote HEAD. [VERIFIED]
- **Acceptance-audit limitations (conditions of the verdict):** [VERIFIED]
  - **Recovery surfaces — device-side vs server-only (F5).** *Device-side in-app recovery exists* (via `syncConflicts` → `SyncConflictBanner` inspect/restore/dismiss), on the device that pushed, for: revision conflicts (transactions & accounts), v2 `BALANCE_NOT_CLIENT_AUTHORITATIVE` refusals, v1 `PROTOCOL_UPGRADE_REQUIRED` refusals, and server-parked transactions (`PENDING_LEDGER_REVIEW`). *Server-only — no in-app/operator surface, requires direct inspection:* the `LegacySnapshotWrite` collection (`state: 'pending_review'`, a v1-refused snapshot); and parked transactions **as seen on a secondary device** (`/sync/pull` gives `synced: false` + `ledgerStatus`, no conflict row). *Client-side-only durability:* a v2 `BALANCE_NOT_CLIENT_AUTHORITATIVE` refusal has no server-side record (only applied metadata + the pushing device's `syncConflicts`).
  - **M1 (medium)** — `persistServerRejection` sets `synced: true` on the converged record for parked/refused writes; not silent (durable conflict row + `ledgerStatus` retained) but a UI keying off `synced` alone would misread a parked write. UI follow-up recommended.
  - **L1 (low)** — v2 refusal durability asymmetry (see above). **L2 (low)** — `failed` under-reports the account concurrent-revision `null`-return and non-409 throws (records stay queued; no loss). **L3 (low, pre-existing)** — direct `PUT /accounts/:localId` silently drops a non-snapshot balance with 200; unreachable from the current client. **L4 (low)** — an unmatched 200 record stays queued with no retry cap. **L5 (low, resolved here)** — prior docs cited stale Git state.
- **Why (audit of the `141541f` WIP):** the acknowledged-write contract was violated on three paths — (a) `/sync/pull` projected transactions without `ledgerStatus` and hard-coded `synced: true`, so a parked write looked applied on another device (F2); (b) `syncAccounts` refused an **entire** legacy account record for any non-snapshot account, discarding legitimate metadata edits (F3); (c) a v2 client's differing balance on a non-snapshot account was silently dropped yet acknowledged as `synced` (F4). [VERIFIED]
- **Fixes delivered:** [VERIFIED]
  - **F1** — brittle test window → brace-matched `extractBlock` structural assertion (`client/tests/batch2cPhase0QueueRetention.test.js`); client suite green.
  - **F2** — `server/controllers/syncController.js` `/sync/pull` returns `ledgerStatus` + `synced: !parked`; client `pullDeltaChanges` stores the server record verbatim.
  - **F3** — `server/controllers/accountController.js` applies safe metadata first, refuses only a *differing* non-snapshot balance.
  - **F4** — v2 refusal surfaces a `BALANCE_NOT_CLIENT_AUTHORITATIVE` conflict (not in `synced`); v1 keeps `PROTOCOL_UPGRADE_REQUIRED` + `LegacySnapshotWrite` parking.
  - **F6** — account conflicts deduped by `localId`; conflicted ids excluded from `synced`.
  - **F5** — deferred (documented): no operator recovery surface for parked `LegacySnapshotWrite` rows (operational limitation, not a data-loss/silent-ack path).
- **Prior task — Batch 2B-2:** **P0 Phase 2 — Batch 2B-2** (Sync Contract Correction — C3/C4/C7). [VERIFIED]
- **Status:** `IMPLEMENTED` / `AWAITING OWNER REVIEW` — commit `d3cfe4e` on `fix/p0-batch2b1-local-user-isolation`, pushed (not merged, not deployed). [VERIFIED]
- **Why (audit of `d3cfe4e`):** [VERIFIED]
  - **C7 FAIL (pre-fix)** — the client sent `X-Ledger-Protocol-Version` only on `POST /{entity}/sync`; its direct `PUT`/`DELETE /transactions` calls carried no version and no `expectedRevision`, so the server classified them **v1**, skipped the revision checks, succeeded unprotected (silent **last-writer-wins**), and deleted the queue row so the protected `/sync` push never ran.
  - **C4 FAIL (pre-fix)** — `syncConflicts` was written but never read (no UI/hook/export): a rejected record was recoverable only via manual IndexedDB inspection. Handling was also non-atomic (possible duplicate rows) and the missing-`serverRecord` branch de-queued without replacing (stranded edit).
- **C7 fix:** Dashboard/Ledger/Transactions transaction **update/delete** now routes **only** through `queueSync('transactions', localId)` → `flushSyncQueue` (header `'X-Ledger-Protocol-Version': '2'` + `expectedRevision: record.baseRevision ?? record.revision ?? null`); the unprotected direct `PUT`/`DELETE` were removed. Updates carry `baseRevision: <tx>.baseRevision ?? <tx>.revision ?? null`. **Creates** stay on the conflict-free immediate `POST /transactions` path (server keys on `localId`, de-duplicates) and capture the returned `revision`. A stale update/delete now yields a recoverable conflict, never a silent overwrite. [VERIFIED]
- **C4 fix:** `flushSyncQueue` conflict handling is sequential, de-duplicated by `(userId, entity, localId)`, persists the conflict row **first** (retaining `localRecord`, never replaced by `null`), replaces the live record **second**, de-queues **last**, wraps each conflict in `try/catch` (a failure leaves the queue row intact and retryable), and explicitly guards a missing `serverRecord` by preserving the local edit. Recovery is user-visible via `getUnresolvedConflicts` / `restoreConflict` / `dismissConflict` (active-user scoped, `conflict.userId !== myUserId` guarded) and the new `SyncConflictBanner.jsx` rendered in `App.jsx`; "Restore my version" re-queues the local record rebased on the current server revision. [VERIFIED]
- **Scope delivered in Batch 2B-2 (`d3cfe4e`):** [VERIFIED]
  - **C3** — `/sync/pull` returns the authoritative server `revision` for transactions and accounts; the client stores it as `baseRevision` (preserving any previously stored value) instead of fabricating `1`, removing the stale-revision `409 REVISION_CONFLICT` on the next push.
  - **C4** — `/sync` `conflicts` are now persisted to the Dexie `syncConflicts` table (rejected local record retained), the local copy converges to the authoritative server record (server-wins), and the matching `syncQueue` row is deleted so rejected records stop retrying indefinitely.
  - **C7** — transaction PUT/DELETE forward `parseProtocolVersion(req)`; legacy (v1) clients that omit `expectedRevision` are accepted again, while v2 clients keep full optimistic-concurrency enforcement.
- **Previous task — Batch 2B-1A** (Local User Isolation & Offline Data Access): `IMPLEMENTED` / `AWAITING OWNER REVIEW` — commits `804c5d0` + `e504873` on `fix/p0-batch2b1-local-user-isolation`, pushed (not merged, not deployed). [VERIFIED]
- **Prior task — Batch 2B-1:** `REJECTED`. [VERIFIED — owner rejected the rejected baseline branch `feat/p0-balance-integrity-batch-2b-1` (`648dfd8`); it remains untouched.]
- **Scope delivered in Batch 2B-1A:** [VERIFIED]
  - C1 — local writes missing `userId` (stamp on create, preserve owner on update).
  - C2 — offline auth identity initialization (cold start, offline login, reload-offline, account switch, fail-closed).
  - C5 — incomplete local user isolation (scoped reads/mutations across pages and services).
  - C6 — notification isolation (per-user stamp/scope/clear; legacy rows quarantined).
- **Security hardening (`e504873`, narrow in-scope correction):** [VERIFIED]
  - A signed-out cold browser startup **no longer binds the previous user's identity** from the offline verifier — `resolvePersistedUserId` now fails closed to `null`.
  - A valid offline login **still restores and binds the correct identity** through the explicit `verifyOfflinePassword()` path before any scoped read.
  - Existing offline authentication behavior preserved (verifier retained on `logout()`; PBKDF2 verification unchanged).
  - Two new behavioral tests: signed-out cold startup → `null`; successful offline login → binds the verified user.
- **Formerly excluded (now delivered in Batch 2B-2 `d3cfe4e`):** C3 (sync pull revision preservation), C4 (server conflict persistence/resolution), C7 (legacy transaction update/delete protocol compatibility). [VERIFIED — implemented in `d3cfe4e`; see Section 3]
- **New artifacts:** `client/src/db/userScope.js` (pure, dependency-free identity/ownership module) and `client/tests/localUserIsolation.test.js` (10 behavioral tests). [VERIFIED]

> **Do not treat Batch 2B-1 as accepted.** It was rejected. Batch 2B-1A delivered only the four scoped defects (C1/C2/C5/C6); C3/C4/C7 were delivered separately in Batch 2B-2 (`d3cfe4e`, Section 3). Both batches still require owner/PM review.

---

## 5. Last Verified Completed Implementation

- **P0 Phase 2 — Batch 2A** (Device Ack, Upload Receipts, Protocol Negotiation, `READ_ONLY`): `ACCEPTED` (not merged/deployed). [HISTORICAL]
  - Branch `feat/p0-balance-integrity-batch-2a`, commit `3209d4def6007a258c23fa9c842ebf20118e0989` (`3209d4d`). [VERIFIED — commit present in this repo's history]
- **P0 Phase 2 — Backend Balance Integrity Batch 1:** `ACCEPTED`. [HISTORICAL]
  - Branch `feat/p0-backend-balance-integrity-batch-1`, commits `fb64250`, `3983bda`, `119de13`. [VERIFIED — commits present]
- **Completed & released stages (offline auth, serialization, proxy/CORS hardening, refresh-token hashing, offline startup performance):** `COMPLETED`. [HISTORICAL]
  - Note carried from docs: Stage 1B-2 refresh-token hashing was deployed but `MongoMemoryServer` local Windows verification is `NOT VERIFIED` (missing `vc_redist`). [HISTORICAL]

**Last verified completed implementation (as recorded here):** Batch 2A, `ACCEPTED`, `3209d4d`. [HISTORICAL, corroborated by commit presence]

---

## 6. Outstanding CI and Cross-Account Isolation Blockers

### 6a. CI — [RESOLVED on `648dfd8`]
Workflow: `Batch 2B-1 MongoDB Replica Set CI Verification` (`.github/workflows/batch2b1-mongo-replica-ci.yml`), triggered on push to the branch; runs a MongoDB 8.0 replica set in Docker and these test files:
`balanceIntegrityBatch2B1Mongo`, `balanceIntegrityBatch2AMongo`, `balanceIntegrityMongoReplica`, `balanceIntegrityBatch1`, `authBatch4`, `authBatch3`, `authBatch2`, `tokenHash`, `userSerialization`, `proxyCors`.

Runs on this branch:

| Run # | Run ID | Commit | Result |
| --- | --- | --- | --- |
| 1 | 49090776251 | `bd06caa` | failure |
| 2 | 49091945237 | `766116c` | failure |
| 3 | 49109222345 | `eed5e6e` | failure |
| 4 | 49190999028 | `bfc1593` | failure |
| 5 | 49195214678 | `648dfd8` (current) | **success** |

- Runs #1–#4 failed due to a MongoDB integration-test **database isolation race**: CI passes one shared `MONGO_REPLICA_TEST_URI` (`.../daily_ledger_batch2b1_test`) to every suite, and `node --test` runs the files in parallel, so the Batch 2A suite and the Batch 2B-1 suite both targeted `daily_ledger_batch2b1_test`. One suite's `dropDatabase()` raced the other's `syncIndexes()`, producing "Cannot create collection daily_ledger_batch2b1_test.<coll> - database is in the process of being dropped" plus `cancelledByParent`.
- Fix (`648dfd8`): each integration suite now derives a **suite-private database name** from the shared replica-set URI. Run #5 on `648dfd8` **passed** (`conclusion: success`), verifying all 10 test files end-to-end on a real MongoDB 8.0 replica set. [VERIFIED via GitHub API]

### 6b. Cross-account local read isolation — [PARTIALLY VERIFIED]
- The documented blocker is "cross-account local read isolation remains unresolved". [HISTORICAL]
- `bfc1593`'s commit subject claims to "enforce cross-account local read isolation", and adds `client/src/db/localDb.js` `getScopedRecords()` + userId scoping. [VERIFIED — code present]
- The dedicated static test `client/tests/batch2b1Isolation.test.js` **passes locally 6/6** in this session. [VERIFIED]
- The prior reported **syntax error in `server/controllers/transactionController.js`** is **not present** at HEAD: `node --check server/controllers/transactionController.js` exits 0. [VERIFIED] (`bfc1593` removed 7 lines from that file.)
- **UNVERIFIED:** whether the owner/ChatGPT has accepted the isolation fix. (CI end-to-end is now **VERIFIED** — run #5 passes, Section 6a.)

---

## 7. Unresolved Cash in Hand Production Discrepancy

Status: `BLOCKED` / `UNRESOLVED`. [HISTORICAL]

- Reported figures: Income `৳4,145`, Expenses `৳1,280`, Expected `৳2,865`. Online/desktop showed `৳4,145`; offline showed `৳2,865` (expenses visible in history). [HISTORICAL]
- Suspected cause: independently synchronized transactions and mutable account balance snapshots. [HISTORICAL]
- A reproduction branch exists: `fix/p0-cash-in-hand-sync-integrity`, commit `b6b8cc3` ("test(sync): reproduce exact 4145 - 1280 = 2865 Cash in Hand P0 incident"). [VERIFIED — branch/commit present]
- **Constraint:** Production balances and financial records must **not** be manually modified. [HISTORICAL — matches Working Agreement & Financial Integrity rules]
- **UNVERIFIED:** whether the discrepancy currently still reproduces in production, and whether `b6b8cc3` is the latest state of that investigation.

---

## 8. Latest Verified Test Results

**Batch 3 — Account Write-Path Alignment & v2 Refusal Durability — command results at commit `11ef0b7` [VERIFIED]:**

| Command | Result |
| --- | --- |
| `node --test` (`client/`, auto-discovery) | **tests 54 / pass 54 / fail 0** (unchanged — Batch 3 is server-only) |
| `node --test tests/{batch2cPhase0Sync,syncContractBatch2B2,balanceIntegrityBatch1,authBatch2,authBatch3,authBatch4,tokenHash,userSerialization,proxyCors}.test.js` (`server/`) | **tests 58 / pass 58 / fail 0** (56 prior + 2 new L3 direct-`PUT` tests; the F4 v2-refusal test and the accepted `balanceIntegrityBatch1` `3 & 5.` test were updated to the new refuse contract) |
| `node --check server/controllers/accountController.js` | exit 0 |
| `npm run build` (`vite build`, from `client/`) | **success** |
| `npm run lint` (`oxlint`, from `client/`) | **0 errors**, 101 warnings (pre-existing) |

The new/updated server runtime tests (model-stubbed, no MongoDB required): **F4 (L1)** pushes a v2 differing balance on a `ledger_derived` account ⇒ the record is excluded from `synced`, a `BALANCE_NOT_CLIENT_AUTHORITATIVE` conflict is surfaced, **and** the refusal is durably parked (`persistRefusedBalanceSnapshot` upsert with `reason: 'BALANCE_NOT_CLIENT_AUTHORITATIVE'`, `protocolVersion: 2`, `payload.balance: 999999`, `state: 'pending_review'`, `opts.upsert: true`). **L3** direct `PUT /accounts/:localId` with a *differing* non-snapshot balance ⇒ `409 { code: 'BALANCE_NOT_CLIENT_AUTHORITATIVE', serverRecord, serverRevision }`, `wrote === false` (nothing applied), and exactly one durable park. **L3** direct `PUT` with an *equal* non-snapshot balance ⇒ `200`, `captured.$set.balance === undefined` (stripped), `persisted === 0`. The accepted `balanceIntegrityBatch1` `3 & 5.` test preserves the stale-revision `409 REVISION_CONFLICT` assertion and now asserts the differing-non-snapshot-balance `409 BALANCE_NOT_CLIENT_AUTHORITATIVE` + one durable park (`payload.balance === 99999`) instead of the former silent strip. [VERIFIED]

**Batch 2 — Sync Outcome Classification & Bounded Retry Safety — command results at commit `9efcf98` [VERIFIED]:**

| Command | Result |
| --- | --- |
| `node --test` (`client/`, auto-discovery) | **tests 54 / pass 54 / fail 0** (52 prior + 2 new: `dbRuntime.test.js` #7 M1, #8 L4) |
| `node --test tests/{batch2cPhase0Sync,syncContractBatch2B2,balanceIntegrityBatch1,authBatch2,authBatch3,authBatch4,tokenHash,userSerialization,proxyCors}.test.js` (`server/`) | **tests 56 / pass 56 / fail 0** (55 prior + 1 new L2 revision-race test) |
| `node --check server/controllers/accountController.js` | exit 0 |
| `npm run build` (`vite build`, from `client/`) | **success** |
| `npm run lint` (`oxlint`, from `client/`) | **0 errors**, 101 warnings (pre-existing) |

The new runtime tests: `dbRuntime.test.js` **#7 (M1)** pushes a write, has the server return a `pendingReview: [{ code: 'PENDING_LEDGER_REVIEW', serverRecord: { ledgerStatus: 'pre_cutover_pending_review', revision: 3 } }]`, and asserts `res.synced === 0`, `res.pendingReview === 1`, the converged live record keeps `synced: false` + `ledgerStatus` + `baseRevision: 3`, exactly one `syncConflicts` row exists, and the queue row is gone. **#8 (L4)** makes the api double throw a `503`; asserts the first flush yields `failed === 1` with `retries === 1` and a future `nextAttemptAt`; an immediate re-flush is skipped (`failed === 0`, retries unchanged — backoff honoured); draining `nextAttemptAt: 0` in a loop retries until `needsAttention === true` at `retries === 5` with the row still present (`syncQueue.count() === 1` — never deleted); an exhausted write is excluded from automatic flushing (`failed === 0`, `needsAttention === 0`); `retryNeedsAttention()` returns `reset === 1`; and a subsequent successful flush yields `synced === 1` with an empty queue. `server/tests/batch2cPhase0Sync.test.js` L2 test: `Account.findOneAndUpdate = async () => null` (lost race) ⇒ `body.synced` excludes the record, `body.failed === 1`, `body.conflicts.length === 0`. [VERIFIED]

**Batch 1 — Client Dexie/IndexedDB runtime harness — command results at commit `c15e8e1` [VERIFIED]:**

| Command | Result |
| --- | --- |
| `node --test` (`client/`, auto-discovery) | **tests 52 / pass 52 / fail 0** (45 prior + 7 new `dbRuntime.test.js`); repeated runs also 7/7 and 52/52 with isolated per-test databases |
| `node --test tests/dbRuntime.test.js` (`client/`) | **tests 7 / pass 7 / fail 0** |
| `npm run build` (`vite build`, from `client/`) | **success** (2283 modules; pre-existing >500 kB chunk warning) |
| `npm run lint` (`oxlint`, from `client/`) | **0 errors**, 101 warnings (pre-existing, in `src/pages/*`) |

Runtime tests execute **real** IndexedDB operations through `fake-indexeddb` (not source inspection): `after()` closes/deletes the DB, and every test starts from a fresh `db.delete()`/`db.open()` for deterministic isolation. The rejected-write ordering test (4b) intentionally logs a captured `Failed to persist sync conflict: Error: simulated storage failure` line — that is the expected, asserted behaviour (the queue row must survive), not a test failure. The offline-identity test performs a real PBKDF2 derivation (~0.4s). No test reaches MongoDB or a real network (the api module is an in-process double). [VERIFIED]

**Batch 2C Phase 0 — command results at code commit `bec5584` (re-verified at the corrected branch tip; see Section 3) [VERIFIED]:**

| Command | Result |
| --- | --- |
| `node --test` (`client/`, auto-discovery) | **tests 45 / pass 45 / fail 0** (incl. new `batch2cPhase0QueueRetention.test.js`; F1 structural fix) |
| `node --test tests/{authBatch2,authBatch3,authBatch4,balanceIntegrityBatch1,proxyCors,syncContractBatch2B2,tokenHash,userSerialization,batch2cPhase0Sync}.test.js` (`server/`) | **tests 55 / pass 55 / fail 0** |
| `npm run build` (`vite build`, from `client/`) | **success** |
| `npm run lint` (`oxlint`, from `client/`) | **0 errors**, 101 warnings (pre-existing) |

`server/tests/batch2cPhase0Sync.test.js` now contains **runtime** (model-stubbed) regressions in addition to the existing ledger-park behavioural cases: **F2** `/sync/pull` marks a `pre_cutover_pending_review` transaction `synced: false` and preserves `ledgerStatus` (a missing value defaults to `legacy`); **F4** a v2 differing balance on a `ledger_derived` account yields a `BALANCE_NOT_CLIENT_AUTHORITATIVE` conflict and is absent from `synced`, while safe metadata is still written; **F3** a legacy metadata-only edit (and a legacy balance equal to the authoritative value) syncs normally, only a *differing* legacy balance is refused; **F6** duplicate conflicting records collapse to a single conflict. The v1 legacy refusal still asserts `body.failed === 1`, `PROTOCOL_UPGRADE_REQUIRED`, `upgradeRequired`/`minProtocolVersion: 2`, and a durable `LegacySnapshotWrite` upsert. `client/tests/batch2cPhase0QueueRetention.test.js` adds a static (F2) assertion that pull stores the server transaction record verbatim (`db.transactions.put({ ...t, … })`).

**Batch 2B-2 Remediation — command results at HEAD `141541f` [VERIFIED]:**

| Command | Result |
| --- | --- |
| `node --test` (`client/`, auto-discovery) | **tests 35 / pass 35 / fail 0** (incl. new `batch2b2Remediation.test.js` ×11 and updated `syncContractBatch2B2.test.js` ×4) |
| `npm run build` (`vite build`, from `client/`) | **success** — built in 849ms |
| `npm run lint` (`oxlint`, from `client/`) | **0 errors**, 101 warnings (pre-existing) |
| server pure suites (`syncContractBatch2B2`, `balanceIntegrityBatch1`, `authBatch2/3/4`, `tokenHash`, `userSerialization`, `proxyCors`) | **tests 39 / pass 39 / fail 0**; the 3 MongoDB-replica suites (17 cases) report **cancelled** locally (`connect ECONNREFUSED 127.0.0.1:27017` — no local replica set; environment limitation, pre-existing, CI-only) |

New suite `client/tests/batch2b2Remediation.test.js` — **11/11 pass** (static source-pattern assertions): C7 — no `api.put(`/`api.delete(` `/transactions` in Dashboard/Ledger/Transactions; each page uses `await queueSync('transactions', localId)`; updates carry `baseRevision: <tx>.baseRevision ?? <tx>.revision ?? null`; creates keep the immediate `api.post('/transactions', …)`; the sync push negotiates `'X-Ledger-Protocol-Version': '2'` + `expectedRevision`. C4 — `getUnresolvedConflicts`/`restoreConflict`/`dismissConflict` exported; recovery guarded by `conflict.userId !== myUserId` (≥2) and `db.syncConflicts.where('userId').equals(myUserId)`; persist-before-replace-before-dequeue ordering; missing-`serverRecord` guard (`if (conflict.serverRecord) {` + `local edit preserved for review`); restore rebases on `conflict.serverRevision`; banner rendered in `App.jsx`.

**Batch 2B-2 — command results at HEAD `d3cfe4e` [VERIFIED]:**

| Command | Result |
| --- | --- |
| `node --test` (`client/`, auto-discovery) | **tests 24 / pass 24 / fail 0** (incl. new `syncContractBatch2B2.test.js` ×4) |
| `node --test tests/syncContractBatch2B2.test.js tests/balanceIntegrityBatch1.test.js` (`server/`) | **tests 15 / pass 15 / fail 0** (incl. new C3/C7 suite ×5) |
| `node --test` on server pure suites (`authBatch2/3/4`, `proxyCors`, `tokenHash`, `userSerialization`) | **tests 24 / pass 24 / fail 0** |
| `node --check` on `transactionController.js`, `syncController.js`, `syncContractBatch2B2.test.js` | exit 0 |
| `npm run build` (`vite build`, from `client/`) | **success** — built in 858ms |
| `npm run lint` (`oxlint`, from `client/`) | **0 errors**, 100 warnings (pre-existing) |

New suites: `server/tests/syncContractBatch2B2.test.js` — **5/5 pass**: (C3) `/sync/pull` returns `revision`; (C7) v1 update without `expectedRevision` succeeds; (C7) v2 update without `expectedRevision` → `409 REVISION_CONFLICT`; (C7) v1 stale `expectedRevision` → `409`; (C7) controller forwards `protocolVersion` to PUT and DELETE. `client/tests/syncContractBatch2B2.test.js` — **4/4 pass** (static contract): C3 `baseRevision` preservation; C4 conflict persistence to `syncConflicts`; C4 conflict de-queue (no indefinite retry); C4 server-wins convergence. The pre-existing static assertions in `client/tests/batch2b1Isolation.test.js` were preserved — the `put({ ...t, userId: myUserId, … })` / `put({ ...a, userId: myUserId, … })` anchors and the `expectedRevision: record.baseRevision ?? record.revision ?? null` check are unchanged, and the suite still passes.

**Batch 2B-2 code-path coverage note:** the changed C3/C7 server logic is exercised by the in-memory harness above (no real MongoDB required). The three MongoDB replica-set suites (`balanceIntegrity*Mongo*.test.js`, `balanceIntegrityMongoReplica.test.js`) were **not** run locally (no replica set on this Windows workstation) and remain **CI-only**; Batch 2B-2 did not alter the `applyAtomicTransaction` ledger math those suites cover.

**Batch 2B-1A — command results at HEAD `e504873` (scope commit `804c5d0` + hardening commit `e504873`) [VERIFIED]:**

| Command | Result |
| --- | --- |
| `node --test` (from `client/`; auto-discovery) | **tests 20 / pass 20 / fail 0** |
| `node --test client/tests/localUserIsolation.test.js` | **tests 10 / pass 10 / fail 0** |
| `npm run build` (`vite build`, from `client/`) | **success** — built in 916ms |
| `npm run lint` (`oxlint`, from `client/`) | **0 errors**, 100 warnings (pre-existing style / React-Compiler warnings) |

Batch 2B-1A new behavioral suite `client/tests/localUserIsolation.test.js` — **10/10 pass**: (1) local transaction write → scoped read; (2) user A cannot read user B's transactions; (3) account + transfer ownership stamped on create and preserved on update; (4) cold offline startup re-establishes persisted identity; (5) **signed-out cold startup does not bind identity from the offline verifier** (returns `null`); (6) **successful offline login restores and binds the verified identity** (`user-a`, via real PBKDF2 `saveOfflineVerifier`/`verifyOfflinePassword`); (7) account switching re-scopes reads; (8) per-user notification read/clear; (9) legacy ownerless records quarantined and preserved, never reassigned; (10) missing/invalid identity fails closed. Test 10 exercises call-site behavior (scoped reads return `[]`; `stampOwnership`/`preserveOwnership` throw).

The two previously-stale static assertions in `client/tests/batch2b1Isolation.test.js` were reconciled to the refactored locations and now pass.

**Security-hardening pass (`e504873`) [VERIFIED]:** `resolvePersistedUserId` now resolves identity only from `daily_ledger_auth.user._id` and `daily_ledger_active_user_id`; the offline-verifier candidate was removed and replaced with an explanatory NOTE (the verifier is a password credential, not proof of an authenticated session). Signed-out cold start → fails closed (`null`); offline login still binds through the explicit `verifyOfflinePassword()` path. Tests 5 and 6 cover both behaviors. No change to `AuthContext.jsx` login/logout or to `offlineAuth.js` PBKDF2 behavior.

**Batch 2B-1A final verification — post-commit diff review of `804c5d0` [VERIFIED]:**
- No ownership or cross-user isolation regressions found. Every create path in `AccountsPage`, `DashboardPage`, `LedgerPage`, `TransactionsPage`, `DepositsPage`, `ToolsPage`, `ProductivityPage` and the services uses `stampOwnership`; every update/delete path uses `preserveOwnership`; all financial reads use `getScopedRecords(...)` / `where('userId').equals(...)`.
- `client/src/db/seedHelper.js` unscoped purge was reviewed: it deletes only by legacy dummy identifiers (`seed_*` localIds and the fixed ids `acc_cash`, `acc_islami_bank`, `acc_prime_bank`, `acc_bkash`, `acc_nagad`, `acc_rocket`). No current code path generates those ids (real records use `uuidv4()`), so it **cannot delete another user's real financial records**. **No fix required.**
- Dexie integration: `getScopedRecords` reads a `userId` index that exists in the v3 schema; `db.version(3).upgrade(migrateV2ToV3)` uses `tx.table(name).toCollection().modify(...)`, includes `notifications`, and quarantines ownerless rows while back-filling `baseRevision` for transactions/accounts. Correct per Dexie's documented upgrade pattern.

**Browser-level integration coverage limitation [VERIFIED — remaining gap]:** the client test runner is plain `node --test`; the repo has **no** `fake-indexeddb` / `jsdom` / `vitest`. The actual Dexie runtime operations (scoped `where('userId')` reads, `bulkDelete`/`primaryKeys` clears) and the `v2 → v3` `.upgrade()` migration are **not executed by any automated test** — only the pure `userScope.js` identity/ownership contract and the `offlineAuth.js` PBKDF2 logic are. Migration + scoped-query correctness rests on static regex tests + code review, not runtime execution. This is the principal remaining verification limitation for Batch 2B-1A.

**Other review findings [VERIFIED]:** (a) `logout()` removes `daily_ledger_auth` and `daily_ledger_active_user_id` but keeps `daily_ledger_offline_verifier` (intentional, to preserve offline sign-in); with the `e504873` fix a signed-out cold reload now **fails closed** rather than re-binding the previous identity, so this is no longer an identity-exposure gap; (b) `LedgerPage`/`TransactionsPage` now sort newest-first via an explicit comparator instead of Dexie `.reverse().sortBy('date')` — an incidental ordering-only change, not isolation-related.

**Earlier session (baseline verification) [VERIFIED]:**

| Command | Result |
| --- | --- |
| `node --test client/tests/batch2b1Isolation.test.js` | **pass 6 / fail 0** |
| `node --test --test-timeout=30000` on server pure tests: `balanceIntegrityBatch1`, `authBatch2`, `authBatch3`, `authBatch4`, `tokenHash`, `userSerialization`, `proxyCors` | **pass 34 / fail 0** |
| `node --check server/controllers/transactionController.js` | exit 0 (no syntax error) |
| `node --check client/src/db/localDb.js` | exit 0 |
| Local environment | Node `v22.18.0`, npm `10.9.3`; `server/node_modules` and `client/node_modules` present |

**Not run locally [UNVERIFIED locally]:** the three MongoDB replica-set test files (`balanceIntegrity*Mongo*.test.js`, `balanceIntegrityMongoReplica.test.js`) — they require a running MongoDB 8.0 replica set, which is not available on this Windows workstation (no Docker, no `mongod`, port 27017 closed; `MongoMemoryServer` blocked by missing `vc_redist`). They were executed in **CI** instead (below). [VERIFIED]

**CI:** run #5 (id 49195214678) on `648dfd8` **passed** — all 10 test files green on a real MongoDB 8.0 replica set. Runs #1–#4 failed (Section 6a). [VERIFIED via GitHub API]

**Static isolation check:** given CI's shared URI, the three integration suites resolve to three **distinct** databases (`daily_ledger_batch2a_test`, `daily_ledger_batch2b1_test`, `daily_ledger_batch1_replica_test`), replica-set params preserved. [VERIFIED]

---

## 9. Exact Next Recommended Action

**Batch 3 (Account Write-Path Alignment & v2 Refusal Durability — L1/L3) is complete, committed, and pushed** on `fix/p0-batch2b1-local-user-isolation` (stacked on the Batch 2 range `5167fb3..d1c97d8` ← Batch 1 `e0ee45e..5167fb3` ← Batch 2C Phase 0 `bec5584`/`58cfc48`/`e0ee45e` ← Batch 2B-2 Remediation `141541f` ← Batch 2B-2 `d3cfe4e` ← Batch 2B-1A `e504873`/`804c5d0`). Batch 3 comprises the **application + tests commit `11ef0b7`** and the **Batch 3 documentation commit** at the branch tip (this change). Await the owner's / ChatGPT's review and instruction before starting any further batch. **Do not request another independent audit** — the batch implementation is complete and awaiting owner review.

Remaining steps:

1. **Owner/PM review** of the Batch 3 commit `11ef0b7` (L1/L3 fixes; client `node --test` 54/54, server pure suites 58/58, build + lint green), then of the stacked Batch 2 commit `9efcf98`, Batch 1 commit `c15e8e1`, Batch 2C Phase 0 `bec5584`, Batch 2B-2 Remediation `141541f`, Batch 2B-2 `d3cfe4e`, and Batch 2B-1A `e504873` if not yet accepted. Acceptance is **UNVERIFIED** and is the owner's call.
2. **Documentation edits** in `CURRENT_STATUS.md` / `AGENT_HANDOVER.md` were made and committed this session (the Batch 3 documentation commit at the branch tip).
3. **Known risks / limitations to weigh during review:** (a) the `needsAttention`/`retryNeedsAttention` recovery surface is **not wired into any UI** — an exhausted write is durably retained and programmatically recoverable, but no component calls `retryNeedsAttention` yet; (b) `MAX_SYNC_RETRIES`/backoff are client-side policy constants with no server coordination; (c) **F5** remains (no operator recovery surface for parked `LegacySnapshotWrite` rows — now covering **both** v1 `PROTOCOL_UPGRADE_REQUIRED` and v2 `BALANCE_NOT_CLIENT_AUTHORITATIVE` refusals); (d) the `SyncConflictBanner` UI/DOM, the `pullDeltaChanges` F2 field-preservation path, and the real axios interceptors remain **non-runtime (static or stubbed)**; (e) the Mongoose-level account race in the L2 test and the Batch 3 account write paths are model-stubbed — a real MongoDB replica race is **CI-only**; (f) L3's new `409` refusal is **not reachable from the current client** (no `PUT /accounts` call site), so it is a boundary-hardening fix, not a live-path behavior change.
4. The rejected branch `feat/p0-balance-integrity-batch-2b-1` must stay untouched. **C3/C4/C7** were delivered in Batch 2B-2 (`d3cfe4e`, this branch) and are no longer outstanding.
5. Merge/deploy/migration each require separate explicit owner approval (Section 10).

---

## 10. Merge, Deployment, and Migration Approval Restrictions

Per [docs/engineering/RELEASE_POLICY.md](./docs/engineering/RELEASE_POLICY.md) and [docs/antigravity/WORKING_AGREEMENT.md](./docs/antigravity/WORKING_AGREEMENT.md). [HISTORICAL — binding]

1. **No merge to `main`** without separate, explicit owner approval.
2. **No deployment** to Vercel (frontend) or Render (backend) without separate, explicit owner approval.
3. **No production cutover or data migration** without separate, explicit owner approval, after a read-only dry-run review and backup-readiness confirmation.
4. Implementation, deployment, and migration approvals must **never be combined**.
5. CI (unit + lint + build + Linux MongoDB 8.0 replica-set) must pass on the **exact commit** before promotion.
6. **Never** manually alter production balances or delete financial data to hide a bug.
7. Preserve all unrelated changes and untracked files; never expose secrets, connection strings, or credentials.

A **commit and push to the feature branch only** was performed for Batch 2B-1A (`648dfd8..804c5d0` and the hardening `804c5d0..e504873` on `fix/p0-batch2b1-local-user-isolation`), for Batch 2B-2 (`e504873..d3cfe4e` on the same branch), for the Batch 2B-2 Remediation (`d3cfe4e..141541f` on the same branch), for Batch 2C Phase 0 (`141541f..bec5584` on the same branch), for the Batch 2C Phase 0 documentation commits (`bec5584..58cfc48`, then `58cfc48..e0ee45e` on the same branch), for **Batch 1** (`e0ee45e..c15e8e1` plus the Batch 1 documentation commit `..5167fb3` on the same branch), for **Batch 2** (`5167fb3..9efcf98` plus the Batch 2 documentation commit `..d1c97d8` on the same branch), and for **Batch 3** (`d1c97d8..11ef0b7` plus the Batch 3 documentation commit on the same branch). **No merge to `main`, no deploy, and no migration were performed**, and none of the above restrictions were waived. (An earlier CI-race fix committed/pushed `bfc1593..648dfd8` on the now-rejected branch `feat/p0-balance-integrity-batch-2b-1`.)

---

## 11. Last Update

- **Last updated:** 2026-12-15 (Asia/Shanghai, UTC+08:00).
- **Updating agent:** TraeCode (engineering agent; model DeepSeek-V4.1-Flash).
- **Change made in this update (Batch 3 — Account Write-Path Alignment & v2 Refusal Durability):** Implemented the **L1/L3** fixes, both confined to the server (no client source changed). **L1:** `server/controllers/accountController.js` renamed `persistRejectedLegacySnapshot` → `persistRefusedBalanceSnapshot` and generalized it (explicit `reason` param) to durably park a refused balance snapshot for **both** protocol versions; `syncAccounts` now parks a **v2** `BALANCE_NOT_CLIENT_AUTHORITATIVE` refusal (previously only `if (protocolVersion < 2)`), closing the asymmetry where only the pushing device's `syncConflicts` row recorded a v2 refusal. **L3:** `updateAccount` replaced the silent `delete updates.balance` with an **atomic refusal** — a differing non-snapshot (`ledger_derived`/`quarantined`) balance now applies **nothing**, durably parks the refused snapshot, and returns `409 { code: 'BALANCE_NOT_CLIENT_AUTHORITATIVE', serverRecord, serverRevision }`; an absent/equal balance is still stripped and the remaining metadata applied (`200`). `server/models/LegacySnapshotWrite.js` JSDoc broadened to describe both refusal reasons (no schema/code change). Tests: `server/tests/batch2cPhase0Sync.test.js` test #8 (F4/L1) updated to assert the durable v2 park + two new **L3** direct-`PUT` tests; `server/tests/balanceIntegrityBatch1.test.js` `3 & 5.` rewritten from the old silent-drop contract to the new refuse contract. Verified: client `node --test` **54/54** (unchanged), server pure suites (9 files) **58/58** (56 prior + 2 new L3), `node --check accountController.js` exit 0, `npm run build` **success**, `npm run lint` **0 errors / 101 pre-existing warnings**. Committed and pushed as `11ef0b7` (4 files, +199/−36, parent `d1c97d8`) plus the Batch 3 documentation commit at the branch tip. **Out of scope (unchanged):** F5 operator recovery surface, wiring `retryNeedsAttention` into UI, and any client-side change. **Limitation:** L3's new `409` is not reachable from the current client (no `PUT /accounts` call site); it is a boundary-hardening fix. No merge, deploy, production migration, account promotion, or financial-data modification.
- **Prior update (Batch 2 — Sync Outcome Classification & Bounded Retry Safety):** Implemented the **M1/L2/L4** fixes so every write resolves to exactly one outcome (`synced` / `conflicts` / `pendingReview` / `failed/needsAttention`). **M1:** `client/src/services/syncService.js` `persistServerRejection` now converges the live record with `synced: false` (was `synced: true`) — a parked/refused write is never represented as applied; conflict-first ordering unchanged. **L2:** `server/controllers/accountController.js` `syncAccounts` throws `REVISION_CONFLICT` when the revision-guarded `findOneAndUpdate` returns `null` (was `return null`), so a lost concurrent-revision race counts in `failed` (was under-reported) and the record stays queued for retry (not surfaced as a durable conflict). **L4:** `flushSyncQueue` adds `MAX_SYNC_RETRIES = 5` bounded exponential backoff (`min(1000·2^(n-1), 60000)` ms) via `nextRetryState`, a `due` filter skipping `needsAttention`/backoff rows, per-item bounded retry on both the unresolved-success and error paths, durable `needsAttention: true` after exhaustion (queue row **never deleted**), the `retryNeedsAttention()` recovery export, and the `{ synced, failed, conflicts, pendingReview, needsAttention }` return shape (forwarded by `syncTwoWay`). Tests: `client/tests/dbRuntime.test.js` runtime #7 (M1 parked write) + #8 (L4 backoff/exhaustion/recovery), `server/tests/batch2cPhase0Sync.test.js` runtime L2 revision-race test, `client/tests/batch2cPhase0QueueRetention.test.js` bounded-retry contract. Verified: client `node --test` **54/54**, server pure suites (9 files) **56/56**, `node --check accountController.js` exit 0, `npm run build` **success**, `npm run lint` **0 errors / 101 pre-existing warnings**. Committed and pushed as `9efcf98` (5 files, +298/−19, parent `5167fb3`) plus the Batch 2 documentation commit (`d1c97d8`) at the branch tip. **Out of scope (unchanged):** F5 operator recovery surface, L1 v2-refusal durability asymmetry, L3 unreachable direct `PUT /accounts`; no change to the `failed`/`conflicts` response-count semantics. **Limitation:** the `needsAttention`/`retryNeedsAttention` recovery surface is not yet wired into any UI. No merge, deploy, production migration, account promotion, or financial-data modification.
- **Prior update (Batch 1 — Client Dexie/IndexedDB Runtime Test Harness):** Implemented test infrastructure only — **no production behavior change**. Added `client/tests/harness/setup.mjs` (test-only runtime harness: `fake-indexeddb/auto`, browser-global shims for `window`/`CustomEvent`/`localStorage`/`sessionStorage`, and Node 22 `module.registerHooks` resolve/load hooks so the real Dexie modules load unmodified under `node --test` and `services/api.js` is replaced by an in-process double) and `client/tests/dbRuntime.test.js` (**7 runtime tests** executing genuine IndexedDB operations): v2→v3 migration (`baseRevision` back-fill + notification quarantine), cross-user scoped-read isolation (fail-closed on null identity), queue retention across `close()`/`open()`, server-rejection conflict persisted before queue removal (with the ordering proof that a failed persist leaves the queue row intact), `restoreConflict` (restore + rebase + re-queue), and cold-start/offline identity binding. Added the `fake-indexeddb` devDependency and a `"test": "node --test"` script (the runner is the built-in one; no other dependency added). Verified: `node --test` (client) **52/52** (45 prior + 7 new), repeatable; `npm run build` **success**; `npm run lint` **0 errors / 101 pre-existing warnings**. Committed and pushed as `c15e8e10950544fa44872a88f60facd3772cb84b` (`c15e8e1`, 4 files, +464/−1, parent `e0ee45e`) plus the Batch 1 documentation commit (`5167fb3`) at the branch tip. **Coverage boundary:** the Dexie runtime paths above are now **runtime-tested**; the `SyncConflictBanner` UI/DOM, the `pullDeltaChanges` F2 field-preservation path, the real axios interceptors, and the MongoDB/Mongoose layer remain **static-only or CI-only**. No merge, deploy, production migration, account promotion, or financial-data modification.
- **Prior update — documentation-state correction (2026-12-15):** Performed the **documentation-state correction** required after the Batch 2C Phase 0 final acceptance audit (verdict **`ACCEPT WITH LIMITATIONS`**). Corrected the stale Git-state claims in `CURRENT_STATUS.md` and `AGENT_HANDOVER.md` — the prior docs cited `bec5584` as HEAD and listed both docs as untracked; they are now **tracked & committed** and HEAD = remote HEAD = the branch tip (see Section 3). Preserved the `ACCEPT WITH LIMITATIONS` verdict and recorded the audit limitations — **M1** (medium), **L1–L5** (low), and the **F5 device-side vs server-only recovery distinction** (device-side in-app recovery, via `syncConflicts` → `SyncConflictBanner`, on the pushing device for revision conflicts / v2 `BALANCE_NOT_CLIENT_AUTHORITATIVE` / v1 `PROTOCOL_UPGRADE_REQUIRED` / server-parked transactions; **server-only direct inspection** for `LegacySnapshotWrite` rows and for parked transactions seen on a secondary device). Re-verified at the corrected tip: client `node --test` **45/45**, server pure suites (9 files) **55/55**, `npm run build` **success**, `npm run lint` **0 errors / 101 pre-existing warnings**. Committed and pushed as the documentation-state-correction commit `e0ee45e` at the branch tip. **Documentation only — no application code changed.** No merge, deploy, production migration, account promotion, or financial-data modification.
- **Prior update — Batch 2C Phase 0 (2026-12-15):** Implemented the **Batch 2C Phase 0 remediation** (read-only audit findings F1–F6 on the uncommitted WIP) and committed/pushed it as **`bec5584`** (12 files, `+1192/−145`, parent `141541f`) on `fix/p0-batch2b1-local-user-isolation`; remote HEAD = local HEAD = `bec5584` at that time. **F1** replaced the brittle 260-char test window with a brace-matched `extractBlock` structural assertion. **F2** `/sync/pull` now returns `ledgerStatus` and `synced: !parked` so a parked (`pre_cutover_pending_review`) write never looks applied on another device; the client `pullDeltaChanges` stores the server record verbatim. **F3** `syncAccounts` applies safe account metadata first and refuses only a *differing* non-snapshot balance (legacy metadata-only edits and matching balances sync normally). **F4** a v2 differing balance on a `ledger_derived`/`quarantined` account now yields a `BALANCE_NOT_CLIENT_AUTHORITATIVE` conflict and is excluded from `synced` (v1 keeps `PROTOCOL_UPGRADE_REQUIRED` + `LegacySnapshotWrite` parking). **F6** account conflicts are deduplicated by `localId`. **F5** deferred and documented (no operator recovery surface for parked `LegacySnapshotWrite` rows — an operational limitation, not a silent-ack/data-loss path). Added runtime (model-stubbed) regressions in `server/tests/batch2cPhase0Sync.test.js` (F2 pull visibility, F4 v2 refusal, F3 metadata preservation/matching-balance, F6 dedup) and a pull-preservation assertion in `client/tests/batch2cPhase0QueueRetention.test.js`. Verified: client `node --test` **45/45**, server pure suites (9 files) **55/55**, `npm run build` success, `npm run lint` 0 errors/101 warnings. Documentation was committed separately as `58cfc48` (see the documentation-state-correction entry above). No merge, deploy, production migration, account promotion, or financial-data modification.
- **Prior update — Batch 2B-2 Remediation (2026-12-14):** Implemented the **Batch 2B-2 Remediation** (audit failures C7/C4 only) and committed/pushed it as **`141541f`** (8 files, `+509/−57`). **C7:** removed the unprotected direct `PUT`/`DELETE /transactions`; every transaction update/delete routes only through the revision-protected `queueSync` → `flushSyncQueue` path. **C4:** hardened `flushSyncQueue` conflict handling (sequential, de-duped, persist-first/de-queue-last, per-conflict `try/catch`, missing-`serverRecord` guard) and added user-visible recovery (`getUnresolvedConflicts`/`restoreConflict`/`dismissConflict` + `SyncConflictBanner.jsx`). Verified: client `node --test` **35/35**, server pure suites **39/39**, `npm run build` success (849ms), `npm run lint` 0 errors/101 warnings.
- **Prior update (same day) — Batch 2B-2:** Implemented **Batch 2B-2 (Sync Contract Correction — C3/C4/C7)**. **C3:** `server/controllers/syncController.js` `/sync/pull` now returns the authoritative `revision` for transactions and accounts; `client/src/services/syncService.js` `pullDeltaChanges` stores `baseRevision` from the server revision (preserving any prior value) instead of fabricating `1`. **C4:** `flushSyncQueue` now consumes the `conflicts` array from `/{entity}/sync`, persists each to the Dexie `syncConflicts` table (rejected local record retained), converges the local copy to the authoritative server record (server-wins), and deletes the matching `syncQueue` row so rejected records stop retrying indefinitely. **C7:** `server/controllers/transactionController.js` `updateTransaction`/`deleteTransaction` now forward `protocolVersion: parseProtocolVersion(req)` — legacy (v1) clients that omit `expectedRevision` are accepted again while v2 concurrency enforcement is intact. Added `server/tests/syncContractBatch2B2.test.js` (5) and `client/tests/syncContractBatch2B2.test.js` (4). Verified: client `node --test` **24/24**, server `syncContractBatch2B2` + `balanceIntegrityBatch1` **15/15**, server other pure suites **24/24**, `node --check` exit 0, `npm run build` success (858ms), `npm run lint` 0 errors. Committed `d3cfe4e` (5 files, +257/−2) and **pushed** to `origin/fix/p0-batch2b1-local-user-isolation` (remote HEAD = local HEAD = `d3cfe4e`; `@{u}...HEAD` = `0 0`). Updated `CURRENT_STATUS.md` (§3/§5) and this file (§3/§4/§8/§9/§10/§11). No merge, deploy, or production migration.
- **Prior update (same day):** Performed the narrow Batch 2B-1A security-hardening correction for the cold-reload-after-logout identity issue. Removed the offline-verifier candidate from `resolvePersistedUserId` in `client/src/db/userScope.js` (a signed-out cold startup now **fails closed** to `null`; a valid offline login still binds the verified identity via the explicit `verifyOfflinePassword()` path). Rewrote test 5 and added test 6 in `client/tests/localUserIsolation.test.js` (now 10 tests). Committed `e504873` and pushed to `origin/fix/p0-batch2b1-local-user-isolation`.
- **Earlier update (same day):** Ran the focused final verification of Batch 2B-1A commit `804c5d0`: reviewed the complete diff (no ownership/isolation regressions), confirmed `seedHelper.js`'s purge is id-bounded and safe (no fix needed), and confirmed the `userScope` → Dexie/`AuthContext` integration is correct.
- **Earliest update (same day):** Implemented Batch 2B-1A (C1/C2/C5/C6) on `fix/p0-batch2b1-local-user-isolation` (baseline `648dfd8`), committed and pushed as **`804c5d0`** (18 files); added `client/src/db/userScope.js` and the suite `client/tests/localUserIsolation.test.js`.
- **Next agent:** update this section per the Permanent Protocol (Section 0) before stopping or switching.

> **Reminder:** This file mixes verified facts (Section 3, 6a, 8), historical documentation (Section 5, 7, 10), and open/unverified items (Section 4, 6b, 7). Re-verify UNVERIFIED items before relying on them.
