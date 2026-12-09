import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzePangePerformance,
  applyPangeCheckpoint,
  evaluatePange24hCheckpoint,
  evaluatePangeLockedReevaluation,
  getPangeScheduledHourFromState,
  runPangeCheckpointScan,
  scorePangeVideo,
} from '../services/pangeSystemService.js';
import AutomationLock from '../models/AutomationLock.js';
import PangeSystemState from '../models/PangeSystemState.js';
import YouTubeCredential from '../models/YouTubeCredential.js';

function queryResult(value) {
  return {
    select() {
      return this;
    },
    lean: async () => value,
  };
}

test('micro-analytics score and rank upload hours, title patterns, hooks, and tags', () => {
  const analysis = analyzePangePerformance([
    {
      videoId: 'winner',
      views24h: 1200,
      avgViewPercentage: 85,
      likes: 90,
      comments: 12,
      shares: 8,
      uploadHourIST: 18,
      titlePattern: 'curiosity-question',
      hookStyle: 'question',
      tags: ['psychology hindi', 'mindset'],
    },
    {
      videoId: 'low',
      views24h: 200,
      avgViewPercentage: 45,
      likes: 5,
      comments: 1,
      shares: 0,
      uploadHourIST: 12,
      titlePattern: 'keyword-first',
      hookStyle: 'curiosity-claim',
      tags: ['life tips'],
    },
  ]);

  assert.ok(scorePangeVideo({ views24h: 1200, avgViewPercentage: 85 }) > 0);
  assert.equal(analysis.sampleCount, 2);
  assert.equal(analysis.bestUploadHourIST, 18);
  assert.equal(analysis.bestTitlePattern, 'curiosity-question');
  assert.equal(analysis.bestHookStyle, 'question');
  assert.equal(analysis.bestTags[0].tag, 'psychology hindi');
});

test('a video beating both saved benchmarks promotes its SEO blueprint and resets failures', () => {
  const state = {
    currentActiveLevel: 2,
    savedLevels: [{
      levelNumber: 2,
      avgViews24h: 500,
      avgRetentionPct: 60,
      winningSeoConfig: { titlePattern: 'keyword-first' },
    }],
    activeExperiment: { experimentId: 'exp-3', variable: 'tagSet' },
    consecutiveFailures: 2,
    mode: 'experimenting',
  };
  const result = evaluatePange24hCheckpoint(state, {
    videoId: 'win',
    views24h: 700,
    avgViewPercentage: 72,
    uploadHourIST: 19,
    tags: ['psychology hindi'],
    winningSeoConfig: { titlePattern: 'curiosity-question' },
    winningHookPattern: 'question',
  }, new Date('2026-12-10T12:00:00.000Z'));

  assert.equal(result.promoted, true);
  assert.equal(result.state.currentActiveLevel, 3);
  assert.equal(result.state.savedLevels.at(-1).winningSeoConfig.titlePattern, 'curiosity-question');
  assert.equal(result.state.consecutiveFailures, 0);
  assert.equal(result.state.activeExperiment, null);
});

test('three underperforming experiment trials roll back to the highest saved level and lock', () => {
  let state = {
    currentActiveLevel: 4,
    savedLevels: [
      { levelNumber: 2, avgViews24h: 200, avgRetentionPct: 50 },
      { levelNumber: 4, avgViews24h: 500, avgRetentionPct: 65 },
    ],
    activeExperiment: { experimentId: 'active-test', variable: 'hookStyle' },
    consecutiveFailures: 0,
    mode: 'experimenting',
  };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const result = evaluatePange24hCheckpoint(state, {
      videoId: `loss-${attempt}`,
      views24h: 300,
      avgViewPercentage: 55,
      activeExperimentId: 'active-test',
      uploadHourIST: 16,
      tags: [],
    }, new Date(`2026-12-${String(10 + attempt).padStart(2, '0')}T12:00:00.000Z`));
    state = result.state;
    if (attempt < 3) assert.equal(result.locked, false);
  }

  assert.equal(state.consecutiveFailures, 3);
  assert.equal(state.currentActiveLevel, 4);
  assert.equal(state.mode, 'locked_ecosystem');
  assert.equal(state.activeExperiment, null);
});

test('seven-day re-evaluation keeps growth above five percent locked and unlocks a plateau', () => {
  const lockedAt = new Date('2026-12-01T00:00:00.000Z');
  const now = new Date('2026-12-09T00:00:00.000Z');
  const baseline = {
    mode: 'locked_ecosystem',
    lockedAt,
    lastLockEvaluationAt: lockedAt,
    savedLevels: [{ levelNumber: 1, avgViews24h: 100, avgRetentionPct: 60 }],
    currentActiveLevel: 1,
  };
  const maturedSnapshot = {
    isTracked: true,
    publishedAt: new Date('2026-12-02T00:00:00.000Z'),
    views7d: 740,
    avgViewPercentage: 62,
  };

  const steady = evaluatePangeLockedReevaluation(baseline, [maturedSnapshot], now);
  assert.equal(steady.evaluated, true);
  assert.equal(steady.unlocked, false);
  assert.equal(steady.state.mode, 'locked_ecosystem');

  const plateau = evaluatePangeLockedReevaluation(baseline, [{
    ...maturedSnapshot,
    views7d: 720,
  }], now);
  assert.equal(plateau.unlocked, true);
  assert.equal(plateau.state.mode, 'experimenting');
  assert.equal(plateau.reason, 'plateau');
});

test('checkpoint scans update only the due metric and record capture time', () => {
  const state = {
    mode: 'experimenting',
    currentActiveLevel: 1,
    savedLevels: [{ levelNumber: 1, avgViews24h: 100, avgRetentionPct: 50 }],
    activeExperiment: null,
    consecutiveFailures: 0,
    videoSnapshots: [{
      videoId: 'recent',
      publishedAt: new Date('2026-12-10T09:00:00.000Z'),
      isTracked: true,
      views1h: null,
      views3h: null,
      views6h: null,
      views12h: null,
      views24h: null,
      views7d: null,
      latestViews: 0,
      likes: 0,
      comments: 0,
      shares: 0,
      avgViewDuration: 0,
      avgViewPercentage: 0,
      checkpointHours: [],
      checkpointCapturedAt: {},
    }],
  };
  const capturedAt = new Date('2026-12-10T12:00:00.000Z');
  const result = applyPangeCheckpoint(state, 'recent', 3, {
    views: 42,
    likes: 4,
    comments: 1,
    shares: 0,
    avgViewDuration: 12,
    avgViewPercentage: 68,
  }, capturedAt);

  const snapshot = result.state.videoSnapshots[0];
  assert.equal(snapshot.views3h, 42);
  assert.deepEqual(snapshot.checkpointHours, [3]);
  assert.equal(snapshot.checkpointCapturedAt.views3h.toISOString(), capturedAt.toISOString());
  assert.equal(snapshot.latestViews, 42);
  assert.equal(snapshot.views24h, null);
});

test('posting time follows the active timing test, then the saved winning level', () => {
  assert.equal(getPangeScheduledHourFromState({
    mode: 'experimenting',
    activeExperiment: { variable: 'uploadHourIST', candidate: 19 },
    savedLevels: [{ levelNumber: 1, winningHourIST: 17 }],
    currentActiveLevel: 1,
  }), 19);
  assert.equal(getPangeScheduledHourFromState({
    mode: 'locked_ecosystem',
    activeExperiment: { variable: 'uploadHourIST', candidate: 19 },
    savedLevels: [{ levelNumber: 1, winningHourIST: 17 }],
    currentActiveLevel: 1,
  }), 17);
});

test('checkpoint scanning defers while a database publishing lease is active', async (t) => {
  t.mock.method(AutomationLock, 'findOne', () => queryResult({ channelId: 'busy-channel' }));
  let distinctCalled = false;
  t.mock.method(YouTubeCredential, 'distinct', async () => {
    distinctCalled = true;
    throw new Error('Should not enumerate channels while publishing is active.');
  });

  const result = await runPangeCheckpointScan();
  assert.equal(result.deferred, true);
  assert.equal(result.skippedChannels, 1);
  assert.equal(distinctCalled, false);
});

test('checkpoint claim uses an atomic two-hour database cooldown', async (t) => {
  const now = new Date('2026-12-10T12:00:00.000Z');
  const updateFilters = [];
  t.mock.method(AutomationLock, 'findOne', () => queryResult(null));
  t.mock.method(YouTubeCredential, 'distinct', async () => ['channel-throttle']);
  t.mock.method(PangeSystemState, 'findOneAndUpdate', (filter) => {
    updateFilters.push(filter);
    return queryResult(updateFilters.length === 1 ? {
      channelId: 'channel-throttle',
      videoSnapshots: [],
      savedLevels: [],
      currentActiveLevel: 0,
      activeExperiment: null,
      consecutiveFailures: 0,
      mode: 'experimenting',
    } : null);
  });

  const result = await runPangeCheckpointScan({ now });
  assert.equal(result.skippedChannels, 1);
  assert.equal(updateFilters.length, 2);
  assert.equal(updateFilters[1].$or[2].lastScanAt.$lte.getTime(), now.getTime() - (2 * 60 * 60 * 1000));
});
