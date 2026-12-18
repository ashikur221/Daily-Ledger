# Daily Ledger — Architecture Overview

**Last Updated:** 2026-12-14  
**Related:** [Project Context](../../PROJECT_CONTEXT.md) | [Financial Integrity](./FINANCIAL_INTEGRITY.md)

---

## Frontend (`client/`)
- **Framework:** React 19 + Vite + React Router.
- **Offline Storage:** Dexie (IndexedDB `DailyLedgerDB`), storing `transactions`, `accounts`, `tools`, `syncQueue`, `notifications` (and `syncConflicts` in v3 on Batch 2B-1).
- **PWA:** `vite-plugin-pwa` (Workbox `generateSW`), precaching shell & lazy-loaded route chunks.
- **Auth & Vault:** `AuthContext` renders the shell non-blocking (`loading: false`), downgrades unverified/offline roles to `'member'`, and guards `/admin` via `AdminRouteGuard`. Client-side Vault uses AES-256-GCM.

## Backend (`server/`)
- **Runtime:** Node.js + Express 5 + Mongoose 9.
- **Database:** MongoDB Atlas 8.0.40 3-node Replica Set (`atlas-t0cdtc-shard-0`), supporting `session.withTransaction()`.
- **Core Collections:** `User` (with hashed `sessions`), `Account`, `Transaction`, `Tool`, `AiConversation`, plus `BalanceLedger`, `DeviceSyncState`, and `UploadReceipt` on Batch 1 / 2A branches.
