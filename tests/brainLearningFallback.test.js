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
