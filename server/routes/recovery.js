const express = require('express');
const router = express.Router();
const { listParkedWrites, resolveParkedWrite } = require('../controllers/recoveryController');
const { protect } = require('../middleware/auth');

/**
 * Batch 4 (F5) — authenticated, user-scoped recovery surface for parked writes.
 *
 * These endpoints never apply financial data (no Account balance write, no
 * ledger event, no record deletion), so they are intentionally NOT gated by
 * `enforceLedgerWriteMode`: acknowledging a refused snapshot is a review action
 * and remains available even while writes are otherwise in maintenance mode.
 */
router.use(protect);

router.get('/pending', listParkedWrites);
router.post('/pending/:id/resolve', resolveParkedWrite);

module.exports = router;
