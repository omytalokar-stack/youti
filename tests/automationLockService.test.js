import assert from 'node:assert/strict';
import test from 'node:test';
import { withSequentialRenderLock } from '../services/automationService.js';
import { buildStaleLeaseFilter } from '../services/automationLockService.js';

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
