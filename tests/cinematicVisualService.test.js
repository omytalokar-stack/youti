import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createFallbackPlan,
  normalizeScenePlan,
  splitCaptionBeats,
} from '../services/cinematicVisualService.js';

test('fallback scene plan covers the complete duration with five distinct, contiguous story beats', () => {
  const scenes = createFallbackPlan(
    'A strange signal crossed the ocean. Scientists found its source beneath the ice.',
    20,
    'cold and mysterious',
  );

  assert.equal(scenes.length, 5);
  assert.equal(scenes[0].start, 0);
  assert.equal(scenes.at(-1).end, 20);
  assert.ok(scenes.every((scene, index) =>
    scene.end > scene.start &&
    (index === 0 || scene.start === scenes[index - 1].end) &&
    scene.prompt.includes('no text'),
  ));
});

test('scene plan validation accepts four exact beats and rejects gaps or incomplete duration', () => {
  const candidate = Array.from({ length: 4 }, (_, index) => ({
    start: index * 5,
    end: (index + 1) * 5,
    visualBeat: `Beat ${index}`,
    prompt: `A detailed cinematic shot of beat ${index}.`,
  }));
  const scenes = normalizeScenePlan(candidate, 20);

  assert.equal(scenes.length, 4);
  assert.equal(scenes.at(-1).end, 20);
  assert.equal(normalizeScenePlan(candidate.map((scene, index) => ({
    ...scene,
    start: scene.start + (index === 1 ? 1 : 0),
  })), 20), null);
  assert.equal(normalizeScenePlan(candidate.slice(0, 3), 20), null);
});

test('active captions are grouped into at most three words with continuous timings', () => {
  const captions = splitCaptionBeats([
    { start: 0, end: 2, text: 'one two three four five six seven' },
    { start: 2, end: 4, text: 'eight nine' },
  ]);

  assert.deepEqual(captions.map(({ text }) => text), ['one two three', 'four five six', 'seven', 'eight nine']);
  assert.equal(captions[0].start, 0);
  assert.equal(captions.at(-1).end, 4);
  assert.ok(captions.every((caption, index) =>
    caption.end > caption.start &&
    caption.text.split(/\s+/u).length <= 3 &&
    (index === 0 || caption.start === captions[index - 1].end),
  ));
});
