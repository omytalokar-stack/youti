import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createAssSubtitleContent,
  createFallbackPlan,
  createImageQuotaCache,
  isZeroImageQuotaError,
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

test('ASS captions use a centered lower-third 58px bold white style and clip to a scene', () => {
  const subtitles = createAssSubtitleContent([
    { start: 2, end: 4, text: 'पहला बीट' },
    { start: 5, end: 7, text: '{NEXT} BEAT' },
  ], 3, 6);

  assert.match(subtitles, /PlayResX: 720/);
  assert.match(subtitles, /PlayResY: 1280/);
  assert.match(subtitles, /Style: Caption,Arial,58,&H00FFFFFF/);
  assert.match(subtitles, /,1,3,2,2,40,40,250,1/);
  assert.match(subtitles, /Dialogue: 0,0:00:00\.00,0:00:01\.00,Caption,,0,0,0,,पहला बीट/);
  assert.match(subtitles, /Dialogue: 0,0:00:02\.00,0:00:03\.00,Caption,,0,0,0,,\\\{NEXT\\\} BEAT/);
});

test('zero image quota is cached per API key without suppressing another available key', () => {
  const cache = createImageQuotaCache();
  const exhausted = Object.assign(
    new Error('429 RESOURCE_EXHAUSTED: limit: 0 for model gemini-2.5-flash-preview-image'),
    { status: 429 },
  );
  const available = Object.assign(new Error('429 RESOURCE_EXHAUSTED: limit: 20'), { status: 429 });

  assert.equal(isZeroImageQuotaError(exhausted), true);
  assert.equal(cache.rememberZeroQuota('primary-key', exhausted), true);
  assert.equal(cache.rememberZeroQuota('backup-key', available), false);
  assert.deepEqual(cache.availableKeys(['primary-key', 'backup-key']), ['backup-key']);
  assert.equal(cache.rememberZeroQuota('backup-key', exhausted), true);
  assert.deepEqual(cache.availableKeys(['primary-key', 'backup-key']), []);
});
