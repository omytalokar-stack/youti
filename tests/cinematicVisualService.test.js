import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadImage } from '@napi-rs/canvas';
import {
  createAssSubtitleContent,
  createVectorSceneFrames,
  createFallbackPlan,
  normalizeScenePlan,
  renderVectorSceneFrame,
  splitCaptionBeats,
} from '../services/cinematicVisualService.js';

const SCENE_TYPES = [
  'hero_silhouette',
  'split_comparison',
  'mind_spotlight',
  'timeline_reveal',
];

function createScene(sceneType) {
  return {
    sceneType,
    subject: 'A focused thinker sees a new pattern',
    prop: 'neural core',
    leftLabel: 'USUAL',
    rightLabel: 'SMART',
    steps: ['NOTICE', 'CONNECT', 'UNDERSTAND', 'REVEAL'],
  };
}

test('fallback scene plan covers the complete duration with contiguous vector story beats', () => {
  const scenes = createFallbackPlan(
    'A strange signal crossed the ocean. Scientists found its source beneath the ice.',
    20,
    'cold and mysterious',
  );

  assert.equal(scenes.length, 5);
  assert.equal(scenes[0].start, 0);
  assert.equal(scenes.at(-1).end, 20);
  assert.deepEqual(new Set(scenes.map(({ sceneType }) => sceneType)), new Set(SCENE_TYPES));
  assert.ok(scenes.every((scene, index) =>
    scene.end > scene.start &&
    (index === 0 || scene.start === scenes[index - 1].end) &&
    SCENE_TYPES.includes(scene.sceneType) &&
    scene.subject &&
    scene.prop,
  ));
});

test('scene plan validation accepts four exact beats and rejects gaps or incomplete duration', () => {
  const candidate = Array.from({ length: 4 }, (_, index) => ({
    start: index * 5,
    end: (index + 1) * 5,
    visualBeat: `Beat ${index}`,
    sceneType: SCENE_TYPES[index],
    subject: `Subject ${index}`,
    prop: `Prop ${index}`,
    leftLabel: 'USUAL',
    rightLabel: 'SMART',
    steps: ['Notice', 'Connect', 'Reveal'],
    prompt: `A detailed cinematic shot of beat ${index}.`,
  }));
  const scenes = normalizeScenePlan(candidate, 20);

  assert.equal(scenes.length, 4);
  assert.equal(scenes.at(-1).end, 20);
  assert.equal(scenes[1].sceneType, 'split_comparison');
  assert.equal(normalizeScenePlan(candidate.map((scene, index) => ({
    ...scene,
    start: scene.start + (index === 1 ? 1 : 0),
  })), 20), null);
  assert.equal(normalizeScenePlan(candidate.slice(0, 3), 20), null);
  assert.equal(normalizeScenePlan(candidate.map((scene, index) => ({
    ...scene,
    sceneType: index === 1 ? 'random_shapes' : scene.sceneType,
  })), 20), null);
});

test('all four vector story types render full-size animated frames with changing motion', async () => {
  for (const [index, sceneType] of SCENE_TYPES.entries()) {
    const scene = createScene(sceneType);
    const initial = renderVectorSceneFrame(scene, index, 0, 2);
    const moving = renderVectorSceneFrame(scene, index, 1, 2);
    const image = await loadImage(initial);

    assert.equal(image.width, 792);
    assert.equal(image.height, 1408);
    assert.notDeepEqual(moving, initial, `${sceneType} should visibly animate over time`);
  }
});

test('vector scene sequences write the frame pattern used by FFmpeg', async () => {
  const workDirectory = await mkdtemp(path.join(os.tmpdir(), 'dimag-vector-test-'));
  try {
    const result = await createVectorSceneFrames({
      scene: createScene('timeline_reveal'),
      sceneIndex: 3,
      durationSeconds: 0.25,
      workDirectory,
      frameRate: 8,
    });
    const frames = await readdir(workDirectory);

    assert.equal(result.mediaType, 'frames');
    assert.equal(result.frameRate, 8);
    assert.match(result.mediaPath, /vector-scene-3-%06d\.jpg$/);
    assert.deepEqual(frames.sort(), [
      'vector-scene-3-000000.jpg',
      'vector-scene-3-000001.jpg',
    ]);
  } finally {
    await rm(workDirectory, { recursive: true, force: true });
  }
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
