import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeVoiceoverDuration } from '../services/renderService.js';

test('voiceovers already within Shorts limits retain their original duration', () => {
  assert.deepEqual(normalizeVoiceoverDuration(21), {
    durationSeconds: 21,
    tempo: 1,
  });
});

test('voiceovers outside Shorts limits are normalized to the nearest boundary', () => {
  assert.deepEqual(normalizeVoiceoverDuration(26.6), {
    durationSeconds: 24,
    tempo: 26.6 / 24,
  });
  assert.deepEqual(normalizeVoiceoverDuration(17.7), {
    durationSeconds: 18,
    tempo: 17.7 / 18,
  });
});

test('invalid voiceover durations are rejected', () => {
  assert.throws(() => normalizeVoiceoverDuration(0), /positive finite number/);
  assert.throws(() => normalizeVoiceoverDuration(Number.NaN), /positive finite number/);
});
