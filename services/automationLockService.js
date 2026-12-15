import { randomUUID } from 'node:crypto';
import AutomationLock from '../models/AutomationLock.js';

const LEASE_DURATION_MS = 5 * 60 * 1000;
const LEASE_HEARTBEAT_MS = 60 * 1000;
const MAX_LEASE_DURATION_MS = 30 * 60 * 1000;
const leaseHeartbeats = new Map();

export function getLeaseUntil(now, publishStartedAt) {
  const maximumLeaseUntil = new Date(publishStartedAt.getTime() + MAX_LEASE_DURATION_MS);
  return new Date(Math.min(now.getTime() + LEASE_DURATION_MS, maximumLeaseUntil.getTime()));
}

export function buildStaleLeaseFilter(channelId, now = new Date()) {
  const staleBefore = new Date(now.getTime() - LEASE_DURATION_MS);
  return {
    channelId,
    $or: [
      { leaseUntil: { $lte: now } },
      { leaseUntil: { $exists: false }, updatedAt: { $lte: staleBefore } },
      {
        leaseUntil: { $exists: false },
        updatedAt: { $exists: false },
        createdAt: { $lte: staleBefore },
      },
    ],
  };
}

function startLeaseHeartbeat(channelId, leaseId, publishStartedAt) {
  const heartbeat = async () => {
    try {
      const result = await AutomationLock.updateOne(
        { channelId, leaseId },
        { $set: { leaseUntil: getLeaseUntil(new Date(), publishStartedAt) } },
      );
      if (result.matchedCount === 0) {
        clearInterval(interval);
        leaseHeartbeats.delete(leaseId);
        console.warn(`[automation] Lease heartbeat stopped because the lease was replaced for channel ${channelId}.`);
      }
    } catch (error) {
      console.error(`[automation] Could not renew publishing lease for channel ${channelId}:`, error);
    }
  };
  const interval = setInterval(heartbeat, LEASE_HEARTBEAT_MS);
  interval.unref();
  leaseHeartbeats.set(leaseId, interval);
}

export async function claimChannelLease(channelId) {
  const now = new Date();
  const leaseId = randomUUID();
  const leaseUntil = getLeaseUntil(now, now);
  const existing = await AutomationLock.findOneAndUpdate(
    buildStaleLeaseFilter(channelId, now),
    { $set: { leaseId, leaseUntil, publishStartedAt: now } },
    { new: true },
  );
  if (existing) {
    startLeaseHeartbeat(channelId, leaseId, now);
    return leaseId;
  }

  try {
    await AutomationLock.create({ channelId, leaseId, leaseUntil, publishStartedAt: now });
    startLeaseHeartbeat(channelId, leaseId, now);
    return leaseId;
  } catch (error) {
    if (error.code === 11000) {
      return null;
    }
    throw error;
  }
}

export async function releaseChannelLease(channelId, leaseId) {
  const heartbeat = leaseHeartbeats.get(leaseId);
  if (heartbeat) {
    clearInterval(heartbeat);
    leaseHeartbeats.delete(leaseId);
  }
  await AutomationLock.deleteOne({ channelId, leaseId });
}
