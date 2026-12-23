# Daily Ledger — Development Roadmap

**Last Updated:** 2026-12-14  
**Related:** [Current Status](../../CURRENT_STATUS.md) | [Release Policy](../engineering/RELEASE_POLICY.md)

---

## P0 Dependency Order

1. **Authentication & Session Reliability**
   - Stage 1A (Offline Auth), 1B-1A/1B (Serialization, Proxy/CORS), 1B-2 (Refresh Token Hashing) — `COMPLETED`.
   - Stage 1B-3 (Shared Session Coordinator) — `BLOCKED` (async cleanup race).
2. **Sync & Data Integrity**
   - Queue protection & atomic transaction/transfer handling (Batch 1 `ACCEPTED`, Batch 2A `ACCEPTED`).
   - Account isolation, switching & revision metadata (Batch 2B-1 `BLOCKED`).
   - Conflict resolution UI & device-ack integration (Batch 2B-2/3/4 — planned).
   - Read-only discovery & dry-run reconciliation (Batch 2C — planned).
   - Account ID migration & production cutover (Future Batch 3 — `BLOCKED` on prerequisites & explicit owner approval).
3. **Backup & Restore**
4. **Financial Calculation Correctness**
5. **Bug Fixes & UX**
6. **Production Verification**
7. **Future Product Features**

---

## Immediate Practical Priority
After resolving the current Batch 2B-1 blocker, the immediate priority is **Daily Usage Recovery**:
- Production health & read-only balance verification.
- Sync consistency & offline behavior.
- Multi-device consistency, queue safety, and backup readiness.

*Production cutover remains blocked until all documented prerequisites are satisfied and the owner grants explicit approval.*
