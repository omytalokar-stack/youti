import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeVoiceoverDuration } from '../services/renderService.js';

test('voiceovers shorter than the 25-second floor are slowed down', () => {
  assert.deepEqual(normalizeVoiceoverDuration(21), {
    durationSeconds: 25,
    tempo: 21 / 25,
  });
  assert.deepEqual(normalizeVoiceoverDuration(30), {
    durationSeconds: 30,
    tempo: 1,
  });
});

test('voiceovers are sped up only when they exceed 36 seconds', () => {
  assert.deepEqual(normalizeVoiceoverDuration(26.6), {
    durationSeconds: 26.6,
    tempo: 1,
  });
  assert.deepEqual(normalizeVoiceoverDuration(40), {
    durationSeconds: 36,
    tempo: 40 / 36,
  });
  assert.deepEqual(normalizeVoiceoverDuration(17.7), {
    durationSeconds: 25,
    tempo: 17.7 / 25,
  });
});

test('invalid voiceover durations are rejected', () => {
  assert.throws(() => normalizeVoiceoverDuration(0), /positive finite number/);
  assert.throws(() => normalizeVoiceoverDuration(Number.NaN), /positive finite number/);
});
