import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadImage } from '@napi-rs/canvas';
import {
  createAssSubtitleContent,
  createNarrationSegments,
  createVectorSceneFrames,
  createFallbackPlan,
  inferPropType,
  inferSceneType,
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
    narrationSlice: 'A focused thinker sees a new pattern',
    propType: 'brain',
    visualBadge: 'BRAIN TRAP',
    subject: 'A focused thinker sees a new pattern',
    prop: 'neural core',
    leftLabel: 'USUAL',
    rightLabel: 'SMART',
    steps: ['NOTICE', 'CONNECT', 'UNDERSTAND', 'REVEAL'],
  };
}

test('fallback scene plan covers the complete duration with contiguous vector story beats', () => {
  const scenes = createFallbackPlan(
    'People choose calm instead fear. Rule one protects your focus. The brain shapes every memory. A leader builds power through discipline. Habits become the path to success.',
    20,
    'cold and mysterious',
  );

  assert.equal(scenes.length, 5);
  assert.equal(scenes[0].start, 0);
  assert.equal(scenes.at(-1).end, 20);
  assert.deepEqual(
    scenes.map(({ narrationSlice }) => narrationSlice).join(' ').split(/\s+/u),
    'People choose calm instead fear. Rule one protects your focus. The brain shapes every memory. A leader builds power through discipline. Habits become the path to success.'.split(/\s+/u),
  );
  assert.ok(scenes.every((scene, index) =>
    scene.end > scene.start &&
    (index === 0 || scene.start === scenes[index - 1].end) &&
    SCENE_TYPES.includes(scene.sceneType) &&
    scene.subject &&
    ['brain', 'clock', 'crown', 'scale', 'stairs', 'shield', 'flame'].includes(scene.propType) &&
    scene.visualBadge.split(/\s+/u).length >= 2 &&
    scene.visualBadge.split(/\s+/u).length <= 3,
  ));
});

test('scene plan validation accepts four exact beats and rejects gaps or incomplete duration', () => {
  const script = 'People choose calm instead fear. Rule one protects your focus. The brain shapes every memory. A leader builds power through discipline.';
  const narrationSegments = createNarrationSegments(script, 20, [], 4);
  const candidate = narrationSegments.map((segment, index) => ({
    ...segment,
    visualBeat: segment.narrationSlice,
    visualBadge: ['CHOICE VS FEAR', 'RULE ONE', 'BRAIN TRAP', 'POWER SHIFT'][index],
    sceneType: inferSceneType(segment.narrationSlice),
    propType: inferPropType(segment.narrationSlice),
    subject: segment.narrationSlice,
    leftLabel: 'USUAL',
    rightLabel: 'SMART',
    steps: ['Notice', 'Connect', 'Reveal'],
    prompt: `A detailed cinematic vector shot of ${segment.narrationSlice}.`,
  }));
  const scenes = normalizeScenePlan(candidate, 20, narrationSegments);

  assert.equal(scenes.length, 4);
  assert.equal(scenes.at(-1).end, 20);
  assert.equal(scenes[0].sceneType, 'split_comparison');
  assert.equal(scenes[1].sceneType, 'timeline_reveal');
  assert.equal(normalizeScenePlan(candidate.map((scene, index) => ({
    ...scene,
    start: scene.start + (index === 1 ? 1 : 0),
  })), 20, narrationSegments), null);
  assert.equal(normalizeScenePlan(candidate.slice(0, 3), 20, narrationSegments), null);
  assert.equal(normalizeScenePlan(candidate.map((scene, index) => ({
    ...scene,
    narrationSlice: index === 1 ? 'rewritten phrase' : scene.narrationSlice,
  })), 20, narrationSegments), null);
  assert.equal(normalizeScenePlan(candidate.map((scene, index) => ({
    ...scene,
    sceneType: index === 1 ? 'random_shapes' : scene.sceneType,
  })), 20, narrationSegments), null);
  assert.equal(normalizeScenePlan(candidate.map((scene, index) => ({
    ...scene,
    propType: index === 1 ? 'clock' : scene.propType,
  })), 20, narrationSegments), null);
});

test('narration slices use valid matching subtitle timestamps when available', () => {
  const segments = createNarrationSegments('A B C D E F G H I J', 10, [
    { start: 0, end: 2, text: 'A B' },
    { start: 2, end: 4, text: 'C D' },
    { start: 4, end: 6, text: 'E F' },
    { start: 6, end: 8, text: 'G H' },
    { start: 8, end: 10, text: 'I J' },
  ]);
  assert.deepEqual(segments.map(({ start, end, narrationSlice }) => [start, end, narrationSlice]), [
    [0, 2, 'A B'],
    [2, 4, 'C D'],
    [4, 6, 'E F'],
    [6, 8, 'G H'],
    [8, 10, 'I J'],
  ]);
});

test('all four vector story types render full-size animated frames with changing motion', async () => {
  for (const [index, sceneType] of SCENE_TYPES.entries()) {
    const scene = createScene(sceneType);
    const initial = renderVectorSceneFrame(scene, index, 0, 2);
    const moving = renderVectorSceneFrame(scene, index, 1, 2);
    const image = await loadImage(initial);

    assert.equal(image.width, 768);
    assert.equal(image.height, 1366);
    assert.notDeepEqual(moving, initial, `${sceneType} should visibly animate over time`);
  }
});

test('all supported vector props and visual badges render cleanly', () => {
  const props = ['brain', 'clock', 'crown', 'scale', 'stairs', 'shield', 'flame'];
  const frames = props.map((propType, index) =>
    renderVectorSceneFrame({ ...createScene('mind_spotlight'), propType }, index, 0, 2),
  );
  const alternateBadge = renderVectorSceneFrame({
    ...createScene('mind_spotlight'),
    visualBadge: 'RULE NUMBER ONE',
  }, 0, 0, 2);

  assert.ok(frames.every((frame) => frame.length > 10_000));
  assert.notDeepEqual(alternateBadge, frames[0]);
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

test('24-second mixed vector storyboard keeps temporary frames below 5 MB', async () => {
  const workDirectory = await mkdtemp(path.join(os.tmpdir(), 'dimag-vector-budget-'));
  const scenes = [
    { ...createScene('hero_silhouette'), propType: 'crown', visualBadge: 'MINDSET SHIFT' },
    { ...createScene('split_comparison'), propType: 'scale', visualBadge: 'CHOICE VS FEAR' },
    { ...createScene('mind_spotlight'), propType: 'brain', visualBadge: 'BRAIN TRAP' },
    { ...createScene('timeline_reveal'), propType: 'stairs', visualBadge: 'RULE NUMBER ONE' },
    { ...createScene('hero_silhouette'), propType: 'flame', visualBadge: 'POWER SHIFT' },
  ];

  try {
    for (const [index, scene] of scenes.entries()) {
      await createVectorSceneFrames({
        scene,
        sceneIndex: index,
        durationSeconds: 4.8,
        workDirectory,
        frameRate: 8,
      });
    }

    const filenames = await readdir(workDirectory);
    const totalBytes = (await Promise.all(
      filenames.map(async (filename) => (await stat(path.join(workDirectory, filename))).size),
    )).reduce((total, size) => total + size, 0);

    assert.equal(filenames.length, 195);
    assert.ok(totalBytes < 5_000_000, `Temporary frames used ${totalBytes} bytes`);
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
