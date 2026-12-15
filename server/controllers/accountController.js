const Account = require('../models/Account');
const LegacySnapshotWrite = require('../models/LegacySnapshotWrite');
const { parseProtocolVersion } = require('../middleware/ledgerWriteMode');

/**
 * Batch 2C Phase 0 / Batch 3 — durably record a REFUSED balance snapshot.
 *
 * A client-supplied balance is only client-authoritative for a `snapshot`
 * account. When a client tries to rewrite the balance of a `ledger_derived` or
 * `quarantined` account, the write is refused. The refused payload is retained
 * here so the value survives on the server too (not only in the pushing device's
 * local `syncConflicts` row) and can be reconciled manually.
 *
 * Covers BOTH protocol versions (Batch 3 / L1 — a v2 refusal previously had no
 * server-side record at all):
 *   - v1 → reason `PROTOCOL_UPGRADE_REQUIRED`
 *   - v2 → reason `BALANCE_NOT_CLIENT_AUTHORITATIVE`
 * One row per (userId, localId) so repeated retries update in place.
 *
 * Never throws: persistence failure must not turn the refusal into an
 * acknowledgement, and the client keeps its own copy in syncConflicts.
 */
const persistRefusedBalanceSnapshot = async ({ userId, localId, record, deviceId, protocolVersion, reason, serverAccount }) => {
  try {
    await LegacySnapshotWrite.findOneAndUpdate(
      { userId, localId },
      {
        $set: {
          deviceId: deviceId || null,
          protocolVersion,
          reason,
          serverBalanceMode: serverAccount?.balanceMode || null,
          serverRevision: serverAccount?.revision ?? null,
          payload: record,
          state: 'pending_review',
          receivedAt: new Date(),
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  } catch (err) {
    console.error('Failed to persist refused balance snapshot:', err);
  }
};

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

    // Batch 3 / L3 — balance authority on the direct write path. A client
    // balance is client-authoritative only for a snapshot account. For a
    // ledger_derived/quarantined account a *differing* balance is refused with a
    // durable server-side record and a conflict response — never silently
    // dropped and acknowledged as applied. An absent or equal value is simply
    // stripped (nothing to refuse).
    const nonSnapshot = existing.balanceMode === 'ledger_derived' || existing.balanceMode === 'quarantined';
    if (nonSnapshot) {
      const balanceProvided = updates.balance !== undefined && updates.balance !== null && updates.balance !== '';
      if (balanceProvided && Number(updates.balance) !== Number(existing.balance)) {
        await persistRefusedBalanceSnapshot({
          userId: req.user._id,
          localId,
          record: req.body,
          deviceId: req?.headers?.['x-device-id'] || null,
          protocolVersion: parseProtocolVersion(req),
          reason: 'BALANCE_NOT_CLIENT_AUTHORITATIVE',
          serverAccount: existing,
        });
        return res.status(409).json({
          code: 'BALANCE_NOT_CLIENT_AUTHORITATIVE',
          message: 'Account balance is not client-authoritative',
          serverRecord: existing,
          serverRevision: existing.revision,
        });
      }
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
    const deviceId = req.headers['x-device-id'] || req.body?.deviceId || null;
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

        // Phase 0 — balance authority. A client-supplied balance is only applied
        // for a new account or a snapshot account. For a ledger_derived or
        // quarantined account the server balance is authoritative: the client's
        // value is never written, and — crucially — a *differing* value is no
        // longer dropped while the record is still acknowledged as synced. Safe
        // metadata (name/type/notes/...) is still applied so a legitimate edit is
        // never lost; the refused balance is surfaced as a durable conflict.
        const balanceProvided = balance !== undefined && balance !== null && balance !== '';
        const nonSnapshot = Boolean(existing) && existing.balanceMode !== 'snapshot';
        const balanceRefused =
          nonSnapshot && balanceProvided && Number(balance) !== Number(existing.balance);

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
        if (!nonSnapshot) {
          setFields.balance = Number(balance) || 0;
        }

        // Apply the safe metadata first so a refused balance never discards the
        // rest of the user's edit.
        const account = existing
          ? await Account.findOneAndUpdate(
              { userId: req.user._id, localId, revision: existing.revision },
              { $set: setFields, $inc: { revision: 1 } },
              { new: true }
            )
          : await Account.findOneAndUpdate(
              { userId: req.user._id, localId },
              { $set: setFields },
              { upsert: true, new: true, setDefaultsOnInsert: true }
            );

        // Concurrent revision change on the revision-guarded write: the change
        // lost the optimistic race and was NOT applied. Classify it as a
        // revision failure (never `synced`) so `failed` reports it accurately and
        // the record is not silently ack'd. It is deliberately NOT surfaced as a
        // durable conflict: the client keeps the write queued and retries it
        // (bounded, with backoff) against a fresh revision — no edit is lost.
        if (!account) throw new Error('REVISION_CONFLICT');

        if (balanceRefused) {
          const code = protocolVersion < 2 ? 'PROTOCOL_UPGRADE_REQUIRED' : 'BALANCE_NOT_CLIENT_AUTHORITATIVE';
          if (protocolVersion < 2) upgradeRequired = true;
          conflicts.push({
            localId,
            code,
            minProtocolVersion: 2,
            serverRevision: account.revision,
            serverRecord: account,
          });
          // L1: durably park the refused snapshot for BOTH protocol versions. A
          // v1 refusal was already parked; a v2 refusal previously had no
          // server-side record, so losing the pushing device lost the refused
          // value and left it recoverable only from that device's syncConflicts.
          await persistRefusedBalanceSnapshot({
            userId: req.user._id,
            localId,
            record: rec,
            deviceId,
            protocolVersion,
            reason: code,
            serverAccount: account,
          });
          throw new Error(code);
        }

        return account;
      })
    );

    const fulfilled = results.filter((r) => r.status === 'fulfilled' && r.value).map((r) => r.value);

    // F6: one record can only produce one conflict. Deduplicate by localId
    // (last write wins) so a duplicated record cannot be double-reported.
    const conflictsByLocalId = new Map();
    for (const c of conflicts) {
      if (!c || c.localId === undefined || c.localId === null) continue;
      conflictsByLocalId.set(c.localId, c);
    }
    const uniqueConflicts = [...conflictsByLocalId.values()];
    const conflictIds = new Set(uniqueConflicts.map((c) => c.localId));

    const appliedRecords = fulfilled.filter((acc) => !conflictIds.has(acc.localId));
    const synced = appliedRecords.map((acc) => acc.localId);
    const syncedItems = appliedRecords.map((acc) => ({
      localId: acc.localId,
      revision: acc.revision,
      deduplicated: false,
      serverRecord: acc,
    }));
    res.json({
      synced,
      syncedItems,
      failed: results.filter((r) => r.status === 'rejected').length,
      conflicts: uniqueConflicts,
      ...(upgradeRequired ? { upgradeRequired: true, minProtocolVersion: 2 } : {}),
    });
  } catch (err) {
    res.status(500).json({ message: 'Sync error' });
  }
};

module.exports = { getAccounts, createAccount, updateAccount, deleteAccount, syncAccounts };
