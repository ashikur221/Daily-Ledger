const express = require('express');
const router = express.Router();
const { getAccounts, createAccount, updateAccount, deleteAccount, syncAccounts } = require('../controllers/accountController');
const { protect } = require('../middleware/auth');
const { enforceLedgerWriteMode } = require('../middleware/ledgerWriteMode');

router.use(protect);

router.get('/', getAccounts);
router.post('/', enforceLedgerWriteMode, createAccount);
router.post('/sync', enforceLedgerWriteMode, syncAccounts);
router.put('/:localId', enforceLedgerWriteMode, updateAccount);
router.delete('/:localId', enforceLedgerWriteMode, deleteAccount);

module.exports = router;
