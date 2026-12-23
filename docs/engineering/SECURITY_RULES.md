# Daily Ledger — Security Rules

**Last Updated:** 2026-12-14

1. **Authentication & Sessions:**
   - Refresh tokens are hashed (SHA-256) in `User.sessions` with atomic rotation and scoped replay detection.
   - Offline mode uses PBKDF2-SHA256 (`600,000` iterations) local verifiers, never receives a server `accessToken`, and is restricted to `role: 'member'`.
2. **Data & Serialization:**
   - `User.toJSON()` and `protect` middleware must strip all password hashes, refresh tokens, and session secrets.
   - Never log or expose `MONGODB_URI`, JWT secrets, tokens, or PII in cross-tab messages or CI logs.
3. **Production & Testing:**
   - Automated tests must delete `process.env.MONGODB_URI` and target only isolated local/CI test databases.
   - Production proxy trust (`trust proxy = 1`) and strict CORS origin allowlists must remain enforced.
