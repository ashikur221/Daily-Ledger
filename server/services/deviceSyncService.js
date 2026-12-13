const DeviceSyncState = require('../models/DeviceSyncState');
const Transaction = require('../models/Transaction');

class DeviceAckError extends Error {
  constructor(message, status, code, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

async function recordDeviceAck({
  userId,
  deviceId,
  protocolVersion = 1,
  ackSeq,
  lastSyncAt = null,
  pendingCount = 0,
  pendingTxRefs = [],
  deps = {},
}) {
  const DeviceModel = deps.DeviceSyncState || DeviceSyncState;
  const TxModel = deps.Transaction || Transaction;

  if (!deviceId || typeof deviceId !== 'string' || !deviceId.trim()) {
    throw new DeviceAckError('deviceId is required', 400, 'INVALID_DEVICE_ID');
  }
  const seqNum = Number(ackSeq);
  if (!Number.isInteger(seqNum) || seqNum < 1) {
    throw new DeviceAckError('ackSeq must be a positive integer', 400, 'INVALID_ACK_SEQ');
  }

  const cleanDeviceId = deviceId.trim();
  const existing = await DeviceModel.findOne({ userId, deviceId: cleanDeviceId });

  if (existing) {
    if (existing.status === 'revoked') {
      throw new DeviceAckError('Device has been revoked', 403, 'DEVICE_REVOKED');
    }
    if (seqNum <= existing.ackSeq) {
      throw new DeviceAckError('Stale or duplicate device acknowledgement', 409, 'STALE_DEVICE_ACK', {
        serverAckSeq: existing.ackSeq,
      });
    }
  }

  const now = new Date();
  const refMap = new Map();
  for (const r of existing?.reportedPendingRefs || []) {
    refMap.set(r.localId, { ...r });
  }

  for (const ref of Array.isArray(pendingTxRefs) ? pendingTxRefs : []) {
    if (!ref?.localId) continue;
    const prev = refMap.get(ref.localId);
    if (!prev) {
      refMap.set(ref.localId, {
        localId: String(ref.localId),
        entity: ref.entity || 'transactions',
        firstReportedAt: now,
        state: 'reported',
        uploadedAt: null,
        receiptId: null,
      });
    }
  }

  // If client reports pendingCount === 0, verify all 'reported' refs exist on server
  const reportedIds = [...refMap.values()].filter((r) => r.state === 'reported').map((r) => r.localId);
  if (Number(pendingCount) === 0 && reportedIds.length > 0) {
    const foundTxs = await TxModel.find({ userId, localId: { $in: reportedIds } });
    const foundSet = new Set(foundTxs.map((t) => t.localId));
    for (const id of reportedIds) {
      const entry = refMap.get(id);
      if (foundSet.has(id)) {
        entry.state = 'uploaded';
        entry.uploadedAt = entry.uploadedAt || now;
      } else {
        entry.state = 'missing_on_server';
      }
    }
  }

  const mergedRefs = [...refMap.values()];
  const updated = await DeviceModel.findOneAndUpdate(
    { userId, deviceId: cleanDeviceId },
    {
      $set: {
        protocolVersion: Number(protocolVersion) >= 1 ? Math.floor(Number(protocolVersion)) : 1,
        ackSeq: seqNum,
        lastSyncAt: lastSyncAt ? new Date(lastSyncAt) : existing?.lastSyncAt || null,
        lastAckAt: now,
        pendingCount: Math.max(0, Number(pendingCount) || 0),
        reportedPendingRefs: mergedRefs,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

  const unresolvedCount = mergedRefs.filter((r) => r.state !== 'uploaded').length;
  const cutoverEligible =
    updated.status === 'active' &&
    updated.protocolVersion >= 2 &&
    updated.pendingCount === 0 &&
    unresolvedCount === 0;

  return {
    device: {
      deviceId: updated.deviceId,
      protocolVersion: updated.protocolVersion,
      ackSeq: updated.ackSeq,
      pendingCount: updated.pendingCount,
      status: updated.status,
      unresolvedRefCount: unresolvedCount,
      cutoverEligible,
    },
  };
}

module.exports = { recordDeviceAck, DeviceAckError };
