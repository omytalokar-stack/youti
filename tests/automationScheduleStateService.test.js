import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getMissedRunReason,
  getScheduleCycleDate,
  getScheduleLocalDate,
  getTodayAutomationStatus,
} from '../services/automationScheduleStateService.js';
import { createCycleGuard, getNextChannelStartAt } from '../services/schedulerService.js';

test('daily scheduled cycle begins at 16:00 Asia/Kolkata, not 16:00 UTC', () => {
  const beforeStart = new Date('2026-11-14T10:29:59.999Z');
  const atStart = new Date('2026-11-14T10:30:00.000Z');

  assert.equal(getScheduleCycleDate(beforeStart, 'Asia/Kolkata', 16, '', ''), null);
  assert.equal(getScheduleCycleDate(atStart, 'Asia/Kolkata', 16, '', ''), '2026-11-14');
});

test('an unfinished cycle remains retryable before the next daily start', () => {
  const beforeStart = new Date('2026-11-14T04:00:00.000Z');

  assert.equal(
    getScheduleCycleDate(beforeStart, 'Asia/Kolkata', 16, '2026-11-13', '2026-11-12'),
    '2026-11-13',
  );
});

test('wake-up check identifies an overdue cycle and reports why it missed the slot', () => {
  const now = new Date('2026-12-09T11:00:00.000Z');
  const today = getScheduleLocalDate(now, 'Asia/Kolkata');

  assert.equal(today, '2026-12-09');
  assert.equal(getScheduleCycleDate(now, 'Asia/Kolkata', 16, '', ''), today);
  assert.equal(getTodayAutomationStatus(now, 'Asia/Kolkata', 16, today, null), 'pending');
  assert.match(getMissedRunReason(null, today), /asleep\/offline/);
});

test('wake-up diagnostics distinguish failed, retrying, and uploaded cycles', () => {
  const now = new Date('2026-12-09T11:00:00.000Z');
  const today = '2026-12-09';
  const failedState = {
    activeCycleDate: today,
    lastRunStatus: 'failed',
    lastRunStep: 'uploading-to-youtube',
    lastRunError: 'YouTube quota exceeded.',
  };

  assert.equal(getTodayAutomationStatus(now, 'Asia/Kolkata', 16, today, failedState), 'retrying');
  assert.match(getMissedRunReason(failedState, today), /uploading-to-youtube.*quota exceeded/);
  assert.equal(
    getTodayAutomationStatus(now, 'Asia/Kolkata', 16, today, { lastSuccessfulCycleDate: today }),
    'uploaded',
  );
});

test('in-memory cycle guard rejects concurrent catch-up checks and unlocks after completion', async () => {
  const guard = createCycleGuard();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let runs = 0;

  assert.equal(guard.run(async () => {
    runs += 1;
    await gate;
  }), true);
  assert.equal(guard.run(async () => {
    runs += 1;
  }), false);
  await Promise.resolve();
  assert.equal(runs, 1);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(guard.isRunning(), false);
  assert.equal(guard.run(async () => {
    runs += 1;
  }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runs, 2);
});

test('channel start slots are separated by at least ten minutes', () => {
  const now = 1_000_000;

  assert.equal(getNextChannelStartAt(null, now), now);
  assert.equal(getNextChannelStartAt(now, now + 60_000), now + 10 * 60_000);
  assert.equal(getNextChannelStartAt(now, now + 12 * 60_000), now + 12 * 60_000);
});
