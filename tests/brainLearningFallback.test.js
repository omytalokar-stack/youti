import assert from 'node:assert/strict';
import test from 'node:test';
import { refreshChannelBrain } from '../services/brainLearningService.js';

test('channel learning reuses saved metrics and diagnosis when both providers fail', async () => {
  const memory = {
    recentVideoMetrics: [{
      videoId: 'video-1',
      title: 'Saved video',
      uploadDate: new Date('2026-01-01T00:00:00.000Z'),
      views: 12,
      averageViewDuration: 8,
      averageViewPercentage: 40,
    }],
    brainDiagnosis: {
      diagnosis: 'Saved diagnosis',
      hookAngle: 'A surprising question',
      visualMood: 'Moody blue',
      pacing: 'Fast opening',
      experimentNote: 'Test a shorter hook',
    },
    experimentNotes: [],
    saveCalls: 0,
    async save() {
      this.saveCalls += 1;
    },
  };

  const result = await refreshChannelBrain(memory, 'channel-1', {
    fetchMetrics: async () => {
      throw new Error('Analytics unavailable');
    },
    diagnose: async () => {
      throw new Error('Gemini unavailable');
    },
    seedPangeHistory: async () => {},
    getPangeStrategy: async () => ({ mode: 'experimenting' }),
  });

  assert.equal(result.recentVideoMetrics[0].videoId, 'video-1');
  assert.equal(result.learning.diagnosis, 'Saved diagnosis');
  assert.match(result.learningWarning, /last saved real metrics/);
  assert.match(result.learningWarning, /last saved diagnosis/);
  assert.equal(memory.saveCalls, 0);
  assert.equal(memory.experimentNotes.length, 0);
});

test('channel learning still fails when providers fail and no saved diagnosis is available', async () => {
  const memory = {
    recentVideoMetrics: [],
    brainDiagnosis: {},
  };

  await assert.rejects(
    refreshChannelBrain(memory, 'channel-1', {
      fetchMetrics: async () => {
        throw new Error('Analytics unavailable');
      },
    }),
    /Analytics unavailable/,
  );
});

test('channel learning persists top video topics, hook patterns, and keywords from real metrics', async () => {
  const memory = {
    recentVideoMetrics: [],
    experimentNotes: [],
    winningTopics: [],
    winningHookPatterns: [],
    topKeywords: [],
    saveCalls: 0,
    async save() {
      this.saveCalls += 1;
    },
  };
  const recentVideoMetrics = [
    { videoId: 'video-1', title: 'Analytics title one', views: 100, averageViewDuration: 8, averageViewPercentage: 20 },
    { videoId: 'video-2', title: 'Analytics title two', views: 60, averageViewDuration: 20, averageViewPercentage: 90 },
    { videoId: 'video-3', title: 'Analytics title three', views: 40, averageViewDuration: 16, averageViewPercentage: 60 },
  ];
  const diagnosis = {
    diagnosis: 'The strongest retention is on psychology topics.',
    hookAngle: 'Start with an unexpected question.',
    visualMood: 'Dark amber spotlight.',
    pacing: 'Reveal the insight early.',
    experimentNote: 'Test one curiosity question.',
  };

  const result = await refreshChannelBrain(memory, 'channel-1', {
    fetchMetrics: async () => recentVideoMetrics,
    diagnose: async () => diagnosis,
    fetchVideoContexts: async (channelId, videoIds) => {
      assert.equal(channelId, 'channel-1');
      assert.deepEqual(videoIds, ['video-2', 'video-1', 'video-3']);
      return [
        {
          videoId: 'video-2',
          title: 'Dark Psychology Ka Hidden Rule',
          hookUsed: 'Kya aapne kabhi is mind trap par gaur kiya?',
          tags: ['dark psychology hindi', 'mindset hindi'],
        },
        {
          videoId: 'video-1',
          title: 'Human Behavior Ka Signal',
          hookUsed: 'Stop making this common mistake.',
          tags: ['psychology facts hindi', 'dark psychology hindi'],
        },
        {
          videoId: 'video-3',
          title: 'Decision Making Ka Habit',
          hookUsed: 'This counter-intuitive habit changes your choices.',
          tags: ['decision making hindi', 'human behavior hindi'],
        },
      ];
    },
    seedPangeHistory: async () => {},
    getPangeStrategy: async () => ({ mode: 'experimenting' }),
  });

  assert.deepEqual(memory.winningTopics, [
    'Dark Psychology Ka Hidden Rule',
    'Human Behavior Ka Signal',
    'Decision Making Ka Habit',
  ]);
  assert.ok(memory.winningHookPatterns[0].startsWith('Curiosity question:'));
  assert.ok(memory.winningHookPatterns[1].startsWith('Contrarian warning:'));
  assert.ok(memory.topKeywords.includes('dark psychology hindi'));
  assert.deepEqual(result.learning.winningTopics, memory.winningTopics);
  assert.deepEqual(result.learning.winningHookPatterns, memory.winningHookPatterns);
  assert.deepEqual(result.learning.topKeywords, memory.topKeywords);
  assert.equal(memory.saveCalls, 1);
});
