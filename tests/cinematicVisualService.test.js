import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { loadImage } from '@napi-rs/canvas';
import {
  CINEMATIC_COMPOSITIONS,
  CINEMATIC_FRAME_RATE,
  createAssSubtitleContent,
  createCinematicVisuals,
  createFallbackPlan,
  createNarrationSegments,
  createVectorSceneFrames,
  normalizeHookText,
  normalizeSceneCode,
  renderVectorSceneFrame,
  selectSceneCompositionSequence,
  splitCaptionBeats,
} from '../services/cinematicVisualService.js';

function createStory() {
  const script = [
    'Bheed ke beech ek insaan akela apni soch badalta hai.',
    'Saboot aur tathya har faisle ka santulan dikhate hain.',
    'Chhupa hua raaz roshni mein sach ko saamne laata hai.',
    'Jaal se nikal kar naye kadam manzil tak pahunchate hain.',
  ].join(' ');
  const subtitleBeats = [
    { start: 0, end: 6, text: 'Bheed ke beech ek insaan akela apni soch badalta hai.' },
    { start: 6, end: 12, text: 'Saboot aur tathya har faisle ka santulan dikhate hain.' },
    { start: 12, end: 18, text: 'Chhupa hua raaz roshni mein sach ko saamne laata hai.' },
    { start: 18, end: 24, text: 'Jaal se nikal kar naye kadam manzil tak pahunchate hain.' },
  ];
  return { script, subtitleBeats };
}

function createSceneCode(script, subtitleBeats) {
  return createNarrationSegments(script, 24, subtitleBeats).map((scene, index) => ({
    ...scene,
    composition: CINEMATIC_COMPOSITIONS[index],
    backdrop: {
      colors: [
        ['#08121D', '#102238', '#243B53', '#0C2033'][index],
        ['#243B53', '#482B50', '#1A5661', '#2D5061'][index],
        ['#E5AE69', '#79C5EE', '#DFBD73', '#F5B65D'][index],
      ],
    },
  }));
}

test('18-24 second narration is split into four ordered acts, not one scene per subtitle beat', () => {
  const { script, subtitleBeats } = createStory();
  const scenes = createNarrationSegments(script, 24, subtitleBeats);

  assert.equal(scenes.length, 4);
  assert.deepEqual(scenes.map(({ start, end }) => [start, end]), [
    [0, 6],
    [6, 12],
    [12, 18],
    [18, 24],
  ]);
  assert.equal(scenes.map(({ narrationSlice }) => narrationSlice).join(' '), script);
  assert.deepEqual(scenes.flatMap(({ subtitleBeats: beats }) => beats), subtitleBeats);
  assert.ok(scenes.every(({ end, start }) => end - start >= 4.5 && end - start <= 6));
});

test('scene narration slices follow timed subtitle words when speech pacing is uneven', () => {
  const firstBeat = { start: 0, end: 10, text: 'one two three four five six seven eight' };
  const secondBeat = { start: 10, end: 20, text: 'nine ten eleven twelve thirteen fourteen fifteen sixteen' };
  const script = `${firstBeat.text} ${secondBeat.text}`;
  const scenes = createNarrationSegments(script, 20, [firstBeat, secondBeat]);

  assert.deepEqual(scenes.map(({ narrationSlice }) => narrationSlice), [
    'one two three four',
    'five six seven eight',
    'nine ten eleven twelve',
    'thirteen fourteen fifteen sixteen',
  ]);
});

test('keyword fallback selects four distinct story-matched compositions without callout badges', () => {
  const { script, subtitleBeats } = createStory();
  const scenes = createFallbackPlan(script, 24, 'dark and curious', subtitleBeats);
  const compositions = scenes.map(({ composition }) => composition);

  assert.equal(scenes.length, 4);
  assert.equal(new Set(compositions).size, 4);
  assert.ok(compositions.includes('crowd_vs_one'));
  assert.ok(compositions.includes('evidence_scale'));
  assert.ok(compositions.includes('hidden_truth_spotlight'));
  assert.ok(compositions.includes('stepping_stones') || compositions.includes('dual_paths'));
  assert.ok(scenes.every((scene) => !('callout' in scene)));
  assert.ok(scenes.every((scene) => !('actors' in scene) && !('elements' in scene)));
  assert.equal(new Set(scenes.map(({ backdrop }) => backdrop.colors.join(','))).size, 4);
});

test('scene composition order varies across consecutive video seeds without losing story matching', () => {
  const { script, subtitleBeats } = createStory();
  const scenes = createFallbackPlan(script, 24, 'dark', subtitleBeats);
  const first = selectSceneCompositionSequence(scenes, 'video-seed-1');
  const next = selectSceneCompositionSequence(scenes, 'video-seed-2', first);

  assert.equal(first.length, 4);
  assert.equal(new Set(first).size, 4);
  assert.equal(new Set(next).size, 4);
  assert.notDeepEqual(next, first);
  const topicFits = [
    ['crowd_vs_one', 'mind_filter'],
    ['evidence_scale'],
    ['hidden_truth_spotlight'],
    ['stepping_stones', 'dual_paths'],
  ];
  assert.ok(next.every((composition, index) => topicFits[index].includes(composition)));
});

test('hook text is limited to 26 characters and four words without ellipsis truncation', () => {
  const hook = normalizeHookText('SOCH BADLO AUR ZINDAGI KO PHIR SE BADLO... EXTRA WORD');

  assert.ok(Array.from(hook).length <= 26);
  assert.ok(hook.split(/\s+/u).length <= 4);
  assert.doesNotMatch(hook, /\.{3}|…/u);
});

test('scene-code validation requires exact narration, timings, valid palettes, and unique compositions', () => {
  const { script, subtitleBeats } = createStory();
  const segments = createSceneCode(script, subtitleBeats);
  const normalized = normalizeSceneCode(segments, script, 24, 'dark', subtitleBeats);

  assert.equal(normalized.length, 4);
  assert.deepEqual(normalized.map(({ composition }) => composition), CINEMATIC_COMPOSITIONS.slice(0, 4));
  assert.equal(normalizeSceneCode(segments.slice(0, -1), script, 24, 'dark', subtitleBeats), null);
  assert.equal(normalizeSceneCode(segments.map((scene, index) => (
    index === 1 ? { ...scene, narrationSlice: 'different spoken text' } : scene
  )), script, 24, 'dark', subtitleBeats), null);
  assert.equal(normalizeSceneCode(segments.map((scene, index) => (
    index === 1 ? { ...scene, composition: segments[0].composition } : scene
  )), script, 24, 'dark', subtitleBeats), null);
  assert.equal(normalizeSceneCode(segments.map((scene, index) => (
    index === 1 ? { ...scene, backdrop: segments[0].backdrop } : scene
  )), script, 24, 'dark', subtitleBeats), null);
  assert.equal(normalizeSceneCode(segments.map((scene, index) => (
    index === 2 ? { ...scene, backdrop: { colors: ['url(javascript:alert(1))', '#000000', '#FFFFFF'] } } : scene
  )), script, 24, 'dark', subtitleBeats), null);
});

test('all six full-frame compositions render distinct 720x1280 vector images', async () => {
  const { script, subtitleBeats } = createStory();
  const scenes = createFallbackPlan(script, 24, 'dark', subtitleBeats);
  const buffers = CINEMATIC_COMPOSITIONS.map((composition, index) => renderVectorSceneFrame({
    composition,
    backdrop: { colors: ['#08121D', '#243B53', '#E5AE69'] },
  }, index, 1, 6));
  const image = await loadImage(buffers[0]);
  const seededA = renderVectorSceneFrame(
    { composition: 'mind_filter', backdrop: { colors: ['#08121D', '#243B53', '#E5AE69'] } },
    0,
    1,
    6,
    24,
    { sceneSeed: 'seed-a' },
  );
  const seededB = renderVectorSceneFrame(
    { composition: 'mind_filter', backdrop: { colors: ['#08121D', '#243B53', '#E5AE69'] } },
    0,
    1,
    6,
    24,
    { sceneSeed: 'seed-b' },
  );

  assert.equal(image.width, 720);
  assert.equal(image.height, 1280);
  assert.equal(new Set(buffers.map((buffer) => buffer.toString('base64'))).size, 6);
  assert.notDeepEqual(seededA, seededB);
  assert.equal(scenes.length, 4);
});

test('24-second story renders four continuous, captioned scenes within the frame and time budgets', async () => {
  const { script, subtitleBeats } = createStory();
  const workDirectory = await mkdtemp(path.join(os.tmpdir(), 'dimag-four-act-vector-'));
  const startedAt = performance.now();
  try {
    const visuals = await createCinematicVisuals({
      script,
      durationSeconds: 24,
      subtitleBeats,
      visualMood: 'dark, atmospheric and suspenseful',
      sceneCode: createSceneCode(script, subtitleBeats),
      workDirectory,
      hookText: 'SOCH BADLO',
    });
    const elapsedMs = performance.now() - startedAt;
    const files = await readdir(workDirectory);
    const totalBytes = (await Promise.all(files.map(async (file) => (
      (await stat(path.join(workDirectory, file))).size
    )))).reduce((total, size) => total + size, 0);

    assert.equal(visuals.scenes.length, 4);
    assert.equal(visuals.scenes.every(({ overlaysBaked }) => overlaysBaked), true);
    assert.ok(visuals.scenes.every(({ frameRate }) => frameRate === CINEMATIC_FRAME_RATE));
    assert.deepEqual(visuals.scenes.map(({ frameCount }) => frameCount), [48, 48, 48, 48]);
    assert.equal(files.length, 192);
    assert.ok(totalBytes < 5_000_000, `Temporary frames used ${totalBytes} bytes`);
    assert.ok(elapsedMs < 15_000, `Synthetic scene render took ${elapsedMs.toFixed(0)}ms`);
    assert.deepEqual(
      visuals.captions.cues.flatMap(({ words }) => words.map(({ text }) => text)),
      subtitleBeats.flatMap(({ text }) => text.split(/\s+/u)),
    );
  } finally {
    await rm(workDirectory, { recursive: true, force: true });
  }
});

test('short fallback scene sequences retain the FFmpeg frame-pattern convention', async () => {
  const workDirectory = await mkdtemp(path.join(os.tmpdir(), 'dimag-vector-test-'));
  const scene = createFallbackPlan(
    'Waqt sab kuch badalta hai.',
    0.25,
    'dark',
    [],
  )[0];
  try {
    const [result] = await createVectorSceneFrames([scene], workDirectory, 0.25);
    const frames = await readdir(workDirectory);

    assert.equal(result.mediaType, 'frames');
    assert.equal(result.frameRate, 8);
    assert.match(result.mediaPath, /vector-story-0-%06d\.jpg$/);
    assert.deepEqual(frames.sort(), [
      'vector-story-0-000000.jpg',
      'vector-story-0-000001.jpg',
    ]);
  } finally {
    await rm(workDirectory, { recursive: true, force: true });
  }
});

test('captions group synchronized words into two- or three-word phrases with gapless timing', () => {
  const captions = splitCaptionBeats([
    { start: 0, end: 2, text: 'one two three four' },
    { start: 2, end: 4, text: 'five six' },
  ]);

  assert.deepEqual(captions.map(({ text }) => text), ['one two three', 'four five six']);
  assert.ok(captions.every(({ words }) => words.length >= 2 && words.length <= 3));
  assert.equal(captions[0].start, 0);
  assert.equal(captions.at(-1).end, 4);
  assert.ok(captions.every((caption, index) => (
    caption.end > caption.start &&
    (index === 0 || caption.start === captions[index - 1].end)
  )));
  assert.deepEqual(captions.flatMap(({ words }) => words.map(({ text }) => text)), [
    'one', 'two', 'three', 'four', 'five', 'six',
  ]);
  assert.equal(captions[1].words[0].start, 1.5);
});

test('ASS caption fallback clips cues to a scene and escapes overlay braces', () => {
  const subtitles = createAssSubtitleContent([
    { start: 2, end: 4, text: 'पहला बीट' },
    { start: 5, end: 7, text: '{NEXT} BEAT' },
  ], 3, 6);

  assert.match(subtitles, /PlayResX: 720/);
  assert.match(subtitles, /PlayResY: 1280/);
  assert.match(subtitles, /Style: Caption,Arial,58,&H00FFFFFF/);
  assert.match(subtitles, /Dialogue: 0,0:00:00\.00,0:00:01\.00,Caption,,0,0,0,,बीट/);
  assert.match(subtitles, /Dialogue: 0,0:00:02\.00,0:00:03\.00,Caption,,0,0,0,,\\\{NEXT\\\}/);
});
