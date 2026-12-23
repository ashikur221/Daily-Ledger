const express = require('express');
const router = express.Router();
const { getTransactions, createTransaction, updateTransaction, deleteTransaction, syncTransactions, purgeSeedData } = require('../controllers/transactionController');
const { protect } = require('../middleware/auth');
const { enforceLedgerWriteMode } = require('../middleware/ledgerWriteMode');

router.use(protect);

router.get('/', getTransactions);
router.post('/', enforceLedgerWriteMode, createTransaction);
router.post('/sync', enforceLedgerWriteMode, syncTransactions);
router.post('/purge-seed', enforceLedgerWriteMode, purgeSeedData);
router.put('/:localId', enforceLedgerWriteMode, updateTransaction);
router.delete('/:localId', enforceLedgerWriteMode, deleteTransaction);

module.exports = router;
