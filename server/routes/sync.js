const express = require('express');
const router = express.Router();
const { pullDeltas, deviceAck } = require('../controllers/syncController');
const { protect } = require('../middleware/auth');

router.use(protect);

// GET /api/sync/pull?since=<ISO_DATE>
router.get('/pull', pullDeltas);

// POST /api/sync/device-ack
router.post('/device-ack', deviceAck);

module.exports = router;
