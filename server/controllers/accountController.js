const Account = require('../models/Account');
const { parseProtocolVersion } = require('../middleware/ledgerWriteMode');

const getAccounts = async (req, res) => {
  try {
    const accounts = await Account.find({ userId: req.user._id, isDeleted: false }).sort({ name: 1 });
    res.json({ accounts });
  } catch (err) {
    res.status(500).json({ message: 'Error fetching accounts' });
  }
};

const createAccount = async (req, res) => {
  try {
    const { localId, name, type, balance, institution, accountNumber, maturityDate, notes, documentUrl, documentName, documentType, clientUpdatedAt } = req.body;
    if (!localId || !name) return res.status(400).json({ message: 'localId and name are required' });

    const account = await Account.findOneAndUpdate(
      { userId: req.user._id, localId },
      {
        $set: {
          name,
          type: type || 'bank',
          balance: Number(balance) || 0,
          institution: institution || '',
          accountNumber: accountNumber || '',
          maturityDate: maturityDate || null,
          notes: notes || '',
          documentUrl: documentUrl || null,
          documentName: documentName || '',
          documentType: documentType || '',
          clientUpdatedAt,
          isDeleted: false,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    res.status(201).json({ account });
  } catch (err) {
    res.status(500).json({ message: 'Error creating account' });
  }
};

const updateAccount = async (req, res) => {
  try {
    const { localId } = req.params;
    const updates = { ...req.body };
    const expectedRevision = updates.expectedRevision;
    delete updates.userId;
    delete updates.expectedRevision;
    delete updates.revision;
    delete updates.balanceMode;
    delete updates.openingBalance;
    delete updates.ledgerCutoverAt;
    delete updates.ledgerSeq;

    const existing = await Account.findOne({ userId: req.user._id, localId });
    if (!existing) return res.status(404).json({ message: 'Account not found' });

    if (expectedRevision !== undefined && existing.revision !== Number(expectedRevision)) {
      return res.status(409).json({
        code: 'REVISION_CONFLICT',
        message: 'Account revision conflict',
        serverRecord: existing,
        serverRevision: existing.revision,
      });
    }

    // Never allow client snapshots to overwrite ledger-controlled or quarantined balances
    if (existing.balanceMode === 'ledger_derived' || existing.balanceMode === 'quarantined') {
      delete updates.balance;
    }

    const filter = { userId: req.user._id, localId, revision: existing.revision };
    const account = await Account.findOneAndUpdate(
      filter,
      { $set: { ...updates, clientUpdatedAt: new Date() }, $inc: { revision: 1 } },
      { new: true }
    );
    if (!account) {
      const latest = await Account.findOne({ userId: req.user._id, localId });
      return res.status(409).json({
        code: 'REVISION_CONFLICT',
        message: 'Account revision conflict',
        serverRecord: latest,
        serverRevision: latest?.revision ?? null,
      });
    }
    res.json({ account });
  } catch (err) {
    res.status(500).json({ message: 'Error updating account' });
  }
};

const deleteAccount = async (req, res) => {
  try {
    const { localId } = req.params;
    const account = await Account.findOneAndUpdate(
      { userId: req.user._id, localId },
      { $set: { isDeleted: true } },
      { new: true }
    );
    if (!account) return res.status(404).json({ message: 'Account not found' });
    res.json({ message: 'Account deleted' });
  } catch (err) {
    res.status(500).json({ message: 'Error deleting account' });
  }
};

const syncAccounts = async (req, res) => {
  try {
    const { records } = req.body;
    if (!Array.isArray(records)) return res.status(400).json({ message: 'records array required' });

    const protocolVersion = parseProtocolVersion(req);
    let upgradeRequired = false;
    const conflicts = [];
    const results = await Promise.allSettled(
      records.map(async (rec) => {
        const {
          localId, name, type, balance, institution, accountNumber,
          maturityDate, notes, documentUrl, documentName, documentType,
          clientUpdatedAt, isDeleted, expectedRevision,
        } = rec;

        const existing = await Account.findOne({ userId: req.user._id, localId });
        if (existing) {
          if (protocolVersion >= 2 && (expectedRevision === undefined || expectedRevision === null)) {
            conflicts.push({ localId, code: 'REVISION_CONFLICT', serverRevision: existing.revision, serverRecord: existing });
            throw new Error('REVISION_CONFLICT');
          }
          if (expectedRevision !== undefined && expectedRevision !== null && existing.revision !== Number(expectedRevision)) {
            conflicts.push({ localId, code: 'REVISION_CONFLICT', serverRevision: existing.revision, serverRecord: existing });
            throw new Error('REVISION_CONFLICT');
          }
        }

        const setFields = {
          name,
          type: type || 'bank',
          institution: institution || '',
          accountNumber: accountNumber || '',
          maturityDate: maturityDate || null,
          notes: notes || '',
          documentUrl: documentUrl || null,
          documentName: documentName || '',
          documentType: documentType || '',
          clientUpdatedAt,
          isDeleted: isDeleted || false,
        };

        // Never overwrite balance for ledger_derived or quarantined accounts
        if (!existing || existing.balanceMode === 'snapshot') {
          setFields.balance = Number(balance) || 0;
        } else if (protocolVersion < 2) {
          upgradeRequired = true;
        }

        if (!existing) {
          return Account.findOneAndUpdate(
            { userId: req.user._id, localId },
            { $set: setFields },
            { upsert: true, new: true, setDefaultsOnInsert: true }
          );
        }

        return Account.findOneAndUpdate(
          { userId: req.user._id, localId, revision: existing.revision },
          { $set: setFields, $inc: { revision: 1 } },
          { new: true }
        );
      })
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled' && r.value).map((r) => r.value);
    const synced = fulfilled.map((acc) => acc.localId);
    const syncedItems = fulfilled.map((acc) => ({
      localId: acc.localId,
      revision: acc.revision,
      deduplicated: false,
      serverRecord: acc,
    }));
    res.json({
      synced,
      syncedItems,
      failed: results.filter((r) => r.status === 'rejected').length,
      conflicts,
      ...(upgradeRequired ? { upgradeRequired: true, minProtocolVersion: 2 } : {}),
    });
  } catch (err) {
    res.status(500).json({ message: 'Sync error' });
  }
};

module.exports = { getAccounts, createAccount, updateAccount, deleteAccount, syncAccounts };
