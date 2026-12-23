# Daily Ledger — Release & Promotion Policy

**Last Updated:** 2026-12-14

## Strict Promotion Gates
1. **Implementation:** Developed on a dedicated feature branch; never directly on `main`.
2. **Verification:** All unit tests, lint, build, and Linux MongoDB 8.0 Replica Set CI must pass on the exact commit.
3. **PM / Owner Acceptance:** Explicit acceptance of the feature branch before any merge.
4. **Merge & Deploy:** Separate explicit owner approval required to merge into `main` and deploy to Vercel (frontend) / Render (backend).
5. **Production Cutover / Migrations:** Separate explicit owner approval required after read-only dry-run review and backup readiness confirmation. Never combine implementation, deployment, and migration approvals.
