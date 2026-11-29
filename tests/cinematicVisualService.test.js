import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { loadImage } from '@napi-rs/canvas';
import {
  CINEMATIC_FRAME_RATE,
  createAssSubtitleContent,
  createCinematicVisuals,
  createFallbackPlan,
  createNarrationSegments,
  createVectorSceneFrames,
  normalizeSceneCode,
  renderVectorSceneFrame,
  splitCaptionBeats,
} from '../services/cinematicVisualService.js';

function createBeats() {
  return [
    { start: 0, end: 4, text: 'Bheed mein soch badli' },
    { start: 4, end: 8, text: 'Waqt ne raaz khola' },
    { start: 8, end: 12, text: 'Dimaag ne jaal toda' },
    { start: 12, end: 16, text: 'Sahi chunav jeet dilata' },
    { start: 16, end: 20, text: 'Akela insaan aage badha' },
    { start: 20, end: 24, text: 'Nayi soch raasta banati' },
  ];
}

function createSceneCode(beats = createBeats()) {
  return beats.map((beat, index) => ({
    ...beat,
    narrationSlice: beat.text,
    backdrop: {
      colors: ['#08121D', '#243B53', ['#E5AE69', '#79C5EE', '#DFBD73'][index % 3]],
      geometry: ['palace_pillars', 'city_night', 'neural_void', 'mountain_peak', 'storm_clouds', 'minimal_studio'][index % 6],
      lightRays: 8,
      particles: 12,
    },
    actors: [{
      x: 42 + (index % 3) * 8,
      y: 76,
      scale: 0.85,
      pose: ['thinking', 'walking', 'pointing', 'reaching_up', 'meditating', 'standing'][index],
      highlight: true,
      motion: { dx: 0.7, dy: 0.4, pulse: 0.04 },
    }, {
      x: 77,
      y: 78,
      scale: 0.58,
      pose: 'crowded',
      highlight: false,
      motion: { dx: 0.2, dy: 0.2, pulse: 0.02 },
    }],
    elements: [{
      icon: ['brain_waves', 'hourglass', 'broken_chain', 'balance_scale', 'golden_crown', 'book_scroll'][index],
      x: 74,
      y: 42,
      size: 18,
      color: '#E5AE69',
      animation: 'pulse',
    }],
    connectors: [{
      type: 'arrow',
      x1: 50,
      y1: 58,
      x2: 74,
      y2: 42,
      color: '#79C5EE',
      animation: 'flow',
    }],
    callout: { text: 'DIMAAGI RAAZ' },
  }));
}

test('narration segmentation preserves every exact timestamped spoken beat', () => {
  const beats = createBeats();
  const script = beats.map(({ text }) => text).join(' ');
  const scenes = createNarrationSegments(script, 24, beats);

  assert.deepEqual(scenes.map(({ start, end, narrationSlice }) => [start, end, narrationSlice]), [
    [0, 4, beats[0].text],
    [4, 8, beats[1].text],
    [8, 12, beats[2].text],
    [12, 16, beats[3].text],
    [16, 20, beats[4].text],
    [20, 24, beats[5].text],
  ]);
});

test('keyword fallback changes actors, geometry, props, and labels to match each beat', () => {
  const script = 'Bheed mein woh akela sochta hai. Waqt ka jaal sabko rokta hai. Sahi chunav se jeet milti hai.';
  const beats = [
    { start: 0, end: 4, text: 'Bheed mein woh akela sochta hai.' },
    { start: 4, end: 8, text: 'Waqt ka jaal sabko rokta hai.' },
    { start: 8, end: 12, text: 'Sahi chunav se jeet milti hai.' },
  ];
  const scenes = createFallbackPlan(script, 12, 'dark and curious', beats);

  assert.equal(scenes.length, beats.length);
  assert.equal(scenes[0].actors.length, 5);
  assert.ok(scenes[0].actors.some(({ highlight }) => highlight));
  assert.ok(scenes[0].elements.some(({ icon }) => icon === 'target_bullseye'));
  assert.ok(scenes[1].elements.some(({ icon }) => icon === 'hourglass'));
  assert.ok(scenes[1].elements.some(({ icon }) => icon === 'broken_chain'));
  assert.ok(scenes[2].elements.some(({ icon }) => icon === 'balance_scale'));
  assert.deepEqual(
    scenes.map(({ backdrop }) => backdrop.geometry),
    ['neural_void', 'city_night', 'mountain_peak'],
  );
  assert.ok(scenes.every(({ callout }) => callout.text.trim().split(/\s+/u).length >= 2));
  assert.ok(scenes.every((scene) => !('sceneType' in scene)));
});

test('scene-code validation rejects rewritten narration and unsafe drawing data', () => {
  const beats = createBeats();
  const script = beats.map(({ text }) => text).join(' ');
  const segments = createNarrationSegments(script, 24, beats);
  const valid = createSceneCode(beats);

  assert.equal(normalizeSceneCode(valid, 24, segments).length, beats.length);
  assert.equal(normalizeSceneCode(valid.slice(0, -1), 24, segments), null);
  assert.equal(normalizeSceneCode(valid.map((scene, index) => ({
    ...scene,
    narrationSlice: index === 1 ? 'different spoken text' : scene.narrationSlice,
  })), 24, segments), null);
  assert.equal(normalizeSceneCode(valid.map((scene, index) => index === 2
    ? { ...scene, elements: [{ ...scene.elements[0], color: 'url(javascript:alert(1))' }] }
    : scene), 24, segments), null);
});

test('dynamic vector frames render at 720x1280 and animate without executable scene code', async () => {
  const scene = createFallbackPlan(
    'Dimaag waqt ka jaal pehchanta hai.',
    4,
    'dark',
    [{ start: 0, end: 4, text: 'Dimaag waqt ka jaal pehchanta hai.' }],
  )[0];
  const still = renderVectorSceneFrame(scene, 0, 0, 4);
  const moving = renderVectorSceneFrame(scene, 0, 1, 4);
  const image = await loadImage(still);

  assert.equal(image.width, 720);
  assert.equal(image.height, 1280);
  assert.notDeepEqual(moving, still);
});

test('24-second story renders every custom beat within frame-size and time budgets', async () => {
  const beats = createBeats();
  const script = beats.map(({ text }) => text).join(' ');
  const workDirectory = await mkdtemp(path.join(os.tmpdir(), 'dimag-dynamic-vector-'));
  const startedAt = performance.now();
  try {
    const visuals = await createCinematicVisuals({
      script,
      durationSeconds: 24,
      subtitleBeats: beats,
      visualMood: 'dark, atmospheric and suspenseful',
      sceneCode: createSceneCode(beats),
      workDirectory,
      hookText: 'SOCH BADLO',
    });
    const elapsedMs = performance.now() - startedAt;
    const frames = await readdir(workDirectory);

    assert.equal(visuals.storyScenes.length, beats.length);
    assert.equal(visuals.scenes.length, 1);
    assert.equal(visuals.scenes[0].overlaysBaked, true);
    assert.equal(visuals.scenes[0].frameRate, CINEMATIC_FRAME_RATE);
    assert.equal(visuals.scenes[0].frameCount, 192);
    assert.equal(frames.length, 192);
    assert.ok(visuals.scenes[0].frameBytes < 5_000_000);
    assert.ok(elapsedMs < 15_000, `Synthetic scene render took ${elapsedMs.toFixed(0)}ms`);
  } finally {
    await rm(workDirectory, { recursive: true, force: true });
  }
});

test('single-scene frame sequences retain the FFmpeg image-pattern convention', async () => {
  const workDirectory = await mkdtemp(path.join(os.tmpdir(), 'dimag-vector-test-'));
  const scene = createFallbackPlan(
    'Waqt sab kuch badalta hai.',
    0.25,
    'dark',
    [],
  )[0];
  try {
    const result = await createVectorSceneFrames({
      scene,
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
