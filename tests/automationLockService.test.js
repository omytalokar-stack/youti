import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isRenderPipelineBusy,
  runIfRenderPipelineIdle,
  withSequentialRenderLock,
} from '../services/automationService.js';
import AutomationLock from '../models/AutomationLock.js';
import {
  buildStaleLeaseFilter,
  claimChannelLease,
  getLeaseUntil,
  releaseChannelLease,
} from '../services/automationLockService.js';

test('lease heartbeat extensions stop at the hard maximum lifetime', () => {
  const startedAt = new Date('2026-11-11T08:00:00.000Z');
  const earlyHeartbeat = new Date('2026-11-11T08:01:00.000Z');
  const lateHeartbeat = new Date('2026-11-11T08:29:00.000Z');
  const expiredHeartbeat = new Date('2026-11-11T08:35:00.000Z');
  const maximumLeaseUntil = new Date('2026-11-11T08:30:00.000Z');

  assert.equal(getLeaseUntil(earlyHeartbeat, startedAt).getTime(), new Date('2026-11-11T08:06:00.000Z').getTime());
  assert.equal(getLeaseUntil(lateHeartbeat, startedAt).getTime(), maximumLeaseUntil.getTime());
  assert.equal(getLeaseUntil(expiredHeartbeat, startedAt).getTime(), maximumLeaseUntil.getTime());
});

test('buildStaleLeaseFilter waits for lease expiry and only ages out legacy locks without a lease', () => {
  const now = new Date('2026-11-11T08:00:00.000Z');
  const filter = buildStaleLeaseFilter('channel-123', now);
  const staleBefore = new Date('2026-11-11T07:55:00.000Z');

  assert.equal(filter.channelId, 'channel-123');
  assert.equal(filter.$or[0].leaseUntil.$lte.getTime(), now.getTime());
  assert.equal(filter.$or[1].leaseUntil.$exists, false);
  assert.equal(filter.$or[1].updatedAt.$lte.getTime(), staleBefore.getTime());
  assert.equal(filter.$or[2].createdAt.$lte.getTime(), staleBefore.getTime());
});

test('database lease rejects a duplicate channel claim', async () => {
  const originalFindOneAndUpdate = AutomationLock.findOneAndUpdate;
  const originalCreate = AutomationLock.create;
  const originalDeleteOne = AutomationLock.deleteOne;
  let leaseExists = false;
  AutomationLock.findOneAndUpdate = async () => null;
  AutomationLock.create = async (lease) => {
    if (leaseExists) {
      throw Object.assign(new Error('duplicate channel lease'), { code: 11000 });
    }
    leaseExists = true;
    return lease;
  };
  AutomationLock.deleteOne = async () => {
    leaseExists = false;
    return { deletedCount: 1 };
  };

  let firstLease;
  try {
    firstLease = await claimChannelLease('channel-lock-test');
    assert.ok(firstLease);
    assert.equal(await claimChannelLease('channel-lock-test'), null);
  } finally {
    if (firstLease) {
      await releaseChannelLease('channel-lock-test', firstLease);
    }
    AutomationLock.findOneAndUpdate = originalFindOneAndUpdate;
    AutomationLock.create = originalCreate;
    AutomationLock.deleteOne = originalDeleteOne;
  }
});

test('sequential render lock does not start the next task until the current task completes', async () => {
  const events = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const first = withSequentialRenderLock(async () => {
    events.push('first-start');
    await firstGate;
    events.push('first-end');
  });
  const second = withSequentialRenderLock(async () => {
    events.push('second-start');
  });

  await Promise.resolve();
  assert.deepEqual(events, ['first-start']);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(events, ['first-start', 'first-end', 'second-start']);
});

test('checkpoint work is skipped while the shared render pipeline lock is busy', async () => {
  let releasePipeline;
  const gate = new Promise((resolve) => {
    releasePipeline = resolve;
  });
  const pipeline = withSequentialRenderLock(() => gate);
  await Promise.resolve();
  assert.equal(isRenderPipelineBusy(), true);
  assert.equal(runIfRenderPipelineIdle(async () => 'should not run'), null);

  releasePipeline();
  await pipeline;
  assert.equal(isRenderPipelineBusy(), false);
  assert.equal(await runIfRenderPipelineIdle(async () => 'scan started'), 'scan started');
});
