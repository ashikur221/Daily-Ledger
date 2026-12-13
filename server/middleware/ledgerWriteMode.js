const enforceLedgerWriteMode = (req, res, next) => {
  if (process.env.LEDGER_WRITE_MODE === 'READ_ONLY') {
    return res.status(503).json({
      code: 'MAINTENANCE_READ_ONLY',
      retryable: true,
      message: 'Service is temporarily in read-only maintenance mode. Your local changes are preserved and will sync automatically.',
    });
  }
  return next();
};

const parseProtocolVersion = (req) => {
  const raw = req?.headers?.['x-ledger-protocol-version'] ?? req?.body?.ledgerProtocolVersion;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;
};

module.exports = { enforceLedgerWriteMode, parseProtocolVersion };
