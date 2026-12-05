import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import {
  CINEMATIC_FRAME_HEIGHT,
  CINEMATIC_FRAME_RATE,
  CINEMATIC_FRAME_WIDTH,
  buildKeywordScenePlan,
  createAssSubtitleContent,
  createCinematicVisuals,
  createFallbackPlan,
  createNarrationSegments,
  createVectorSceneFrames,
  drawCartoonCharacter,
  drawStoryAtmosphere,
  drawStoryEnvironment,
  drawStoryProp,
  normalizeHookText,
  normalizeSceneCode,
  renderVectorSceneFrame,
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
    narration: scene.narration,
    code: [
      `const glow = ctx.createRadialGradient(w / 2, ${470 + index * 24}, 2, w / 2, ${570 + index * 24}, 210);`,
      `glow.addColorStop(0, '${['#E5AE69', '#79C5EE', '#DFBD73', '#F5B65D'][index]}');`,
      "glow.addColorStop(1, 'rgba(0, 0, 0, 0)');",
      'ctx.fillStyle = glow;',
      'ctx.beginPath();',
      `ctx.arc(w / 2 + Math.sin(t) * 28, ${570 + index * 24}, 140, 0, Math.PI * 2);`,
      'ctx.fill();',
      "ctx.fillStyle = '#FFFFFF';",
      "ctx.font = 'bold 34px Arial';",
      "ctx.textAlign = 'center';",
      `ctx.fillText(${JSON.stringify(scene.narration.split(/\s+/u).slice(0, 2).join(' '))}, w / 2, 820);`,
    ].join('\n'),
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

test('25-35 second narration is split into eight timestamped micro-beats', () => {
  const words = Array.from({ length: 64 }, (_, index) => `word${index}`);
  const script = words.join(' ');
  const subtitleBeats = Array.from({ length: 8 }, (_, index) => ({
    start: index * 4,
    end: (index + 1) * 4,
    text: words.slice(index * 8, (index + 1) * 8).join(' '),
  }));
  const scenes = createNarrationSegments(script, 32, subtitleBeats);

  assert.equal(scenes.length, 8);
  assert.deepEqual(scenes.map(({ start, end }) => [start, end]), Array.from(
    { length: 8 },
    (_, index) => [index * 4, (index + 1) * 4],
  ));
  assert.equal(scenes.map(({ narration }) => narration).join(' '), script);
  assert.deepEqual(scenes.flatMap(({ subtitleBeats: beats }) => beats), subtitleBeats);
});

test('fallback scenes use narration-driven palettes and no fixed compositions', () => {
  const { script, subtitleBeats } = createStory();
  const scenes = createFallbackPlan(script, 24, 'dark and curious', subtitleBeats);

  assert.equal(scenes.length, 4);
  assert.deepEqual(scenes.map(({ narration }) => narration), createNarrationSegments(script, 24, subtitleBeats).map(({ narration }) => narration));
  assert.ok(scenes.every((scene) => scene.code === null));
  assert.ok(scenes.every((scene) => !('composition' in scene)));
  assert.equal(new Set(scenes.map(({ backdrop }) => backdrop.colors.join(','))).size, 4);
});

test('offline fallback illustrates pause, neural, balance, steps, and trap keywords differently', () => {
  const colors = ['#101820', '#29445A', '#F3C969'];
  const narrations = [
    'Do log chup rehkar baat sunte hain.',
    'Dimaag ke neural pathways nayi soch jagate hain.',
    'Faisle ka santulan har taraf dikhata hai.',
    'Kadam badhakar manzil tak pahunch jao.',
    'Jaal ka tala tod kar bahar niklo.',
    'Spotlight mein chhupa key aur mask sach dikhate hain.',
    'Chess ki seedhiyan manzil tak le jaati hain.',
  ];
  const frames = narrations.map((narration, index) => renderVectorSceneFrame({
    narration,
    backdrop: { colors },
  }, index, 1, 6, 18, { sceneSeed: 'offline-keyword-test' }));

  assert.equal(new Set(frames.map((frame) => frame.toString('base64'))).size, narrations.length);
});

test('cartoon rig draws all supported expressions, gestures, story environments, and props', () => {
  const canvas = createCanvas(720, 1280);
  const drawingContext = canvas.getContext('2d');
  const emotions = ['neutral', 'tense', 'thinking', 'realization', 'confident'];
  const actions = ['idle', 'pointing', 'thinking_chin', 'shielding', 'celebrating', 'reaching'];
  const environments = ['studio_spotlight', 'city_night', 'mind_room', 'crossroads', 'clock_tower'];
  const props = [
    'glowing_phone', 'thought_cloud', 'golden_scale', 'locked_door_key',
    'chess_crown', 'hourglass', 'spotlight_mirror',
  ];

  for (const [index, emotion] of emotions.entries()) {
    drawCartoonCharacter(drawingContext, {
      x: 120 + index * 120,
      groundY: 850,
      emotion,
      action: actions[index % actions.length],
      gazeX: 4,
      time: index / 2,
    });
  }
  for (const [index, kind] of environments.entries()) {
    drawStoryEnvironment(drawingContext, { kind, time: index });
  }
  for (const [index, kind] of props.entries()) {
    drawStoryProp(drawingContext, {
      kind,
      x: 100 + (index % 4) * 170,
      y: 440 + Math.floor(index / 4) * 280,
      scale: 0.35,
      time: index,
    });
  }
  drawStoryAtmosphere(drawingContext, {
    kind: 'focus_rings',
    x: 360,
    y: 590,
    radius: 210,
    accent: '#F2C66D',
    time: 1.5,
  });
  const pixels = drawingContext.getImageData(0, 0, canvas.width, canvas.height).data;
  assert.ok(pixels.some((value, index) => index % 4 === 3 && value > 0));
});

test('offline scene plans map Hindi and Hinglish keywords to full-stage acting', () => {
  const narrations = [
    'Focus mein chhupa blind spot ab saamne aata hai.',
    'Phone ping par uski nazar screen par gayi.',
    'Galti aur bias mirror mein dikhte hain.',
    'Choice ka scale sach dikhata hai.',
    'Aadat har step se mazboot hoti hai.',
    'Waqt har faisle ko badalta hai.',
  ];
  const sceneSeed = 'offline-fallback-video-one';
  const plans = narrations.map((narration, beatIndex) => (
    buildKeywordScenePlan({ narration }, sceneSeed, beatIndex)
  ));
  const framings = plans.map(({ framing }) => framing.name);
  assert.deepEqual(plans.map(({ semantic }) => semantic), [
    'focus_blind_spot',
    'phone_ping',
    'mistake_bias_mirror',
    'choice_scale',
    'habit_step',
    'time_waqt',
  ]);
  assert.deepEqual(plans.map(({ prop }) => prop), [
    null,
    'glowing_phone',
    'spotlight_mirror',
    'golden_scale',
    null,
    'hourglass',
  ]);
  assert.ok(plans.every(({ framing }) => framing.characterScale >= 1.45));
  assert.equal(new Set(framings).size, 4);
  for (let index = 1; index < plans.length; index += 1) {
    assert.notEqual(framings[index], framings[index - 1]);
  }
  assert.notEqual(
    buildKeywordScenePlan({ narration: narrations[0] }, 'offline-fallback-video-two', 0).framing.name,
    plans[0].framing.name,
  );
});

test('scene-code validation requires exact narration, timings, and bounded JavaScript', () => {
  const { script, subtitleBeats } = createStory();
  const generated = createSceneCode(script, subtitleBeats);
  const normalized = normalizeSceneCode(generated, script, 24, 'dark', subtitleBeats);

  assert.equal(normalized.length, 4);
  assert.deepEqual(normalized.map(({ narration }) => narration), generated.map(({ narration }) => narration));
  assert.ok(normalized.every(({ code }) => typeof code === 'string'));
  assert.equal(normalizeSceneCode(generated.slice(0, -1), script, 24, 'dark', subtitleBeats), null);
  assert.equal(normalizeSceneCode(generated.map((scene) => ({
    ...scene,
    code: 'x'.repeat(3100),
  })), script, 24, 'dark', subtitleBeats), null);
  assert.equal(normalizeSceneCode(generated.map((scene, index) => (
    index === 1 ? { ...scene, narration: 'different spoken text' } : scene
  )), script, 24, 'dark', subtitleBeats), null);
  const blockedCode = normalizeSceneCode(generated.map((scene, index) => (
    index === 2 ? { ...scene, code: 'ctx.fillText(typeof process, w / 2, h / 2);' } : scene
  )), script, 24, 'dark', subtitleBeats);
  assert.equal(blockedCode[2].code, null);
  assert.match(blockedCode[2].codeError, /forbidden/u);
});

test('custom Canvas code executes in the restricted VM without exposing host function prototypes', async () => {
  const { script, subtitleBeats } = createStory();
  const generated = createSceneCode(script, subtitleBeats);
  generated[0].code = [
    "if (ctx.fillRect['con' + 'structor'] !== undefined) throw 'host function leaked';",
    "ctx.fillStyle = '#FFFFFF';",
    'ctx.fillRect(0, 260, w, 660);',
    "ctx.fillStyle = '#000000';",
    "ctx.font = 'bold 44px Arial';",
    "ctx.textAlign = 'center';",
    "ctx.fillText('CUSTOM SCENE', w / 2, 590 + Math.sin(t) * 20);",
  ].join('\n');
  const [scene] = normalizeSceneCode(generated, script, 24, 'dark', subtitleBeats);
  const fallback = createFallbackPlan(script, 24, 'dark', subtitleBeats)[0];
  const customFrame = renderVectorSceneFrame(scene, 0, 1, 6, 24);
  const fallbackFrame = renderVectorSceneFrame(fallback, 0, 1, 6, 24);
  const image = await loadImage(customFrame);

  assert.equal(image.width, 540);
  assert.equal(image.height, 960);
  assert.notDeepEqual(customFrame, fallbackFrame);
});

test('Gemini scenes can call the bounded cartoon rig from the restricted VM', async () => {
  const { script, subtitleBeats } = createStory();
  const generated = createSceneCode(script, subtitleBeats);
  generated[0].code = [
    "if (rig.drawCartoonCharacter['con' + 'structor'] !== undefined) throw 'host function leaked';",
    "rig.drawStoryEnvironment(ctx, {kind: 'mind_room', time: t});",
    "rig.drawStoryAtmosphere(ctx, {kind: 'light_rays', x: 350, y: 540, radius: 380, accent: '#F2C66D', time: t});",
    "rig.drawStoryProp(ctx, {kind: 'glowing_phone', x: 470, y: 610, scale: 0.55, time: t});",
    "rig.drawCartoonCharacter(ctx, {x: 250, groundY: 850, emotion: 'realization', action: 'pointing', gazeX: 5, time: t});",
  ].join('\n');
  const [scene] = normalizeSceneCode(generated, script, 24, 'dark', subtitleBeats);
  const frame = renderVectorSceneFrame(scene, 0, 1, 6, 24);
  const image = await loadImage(frame);

  assert.equal(image.width, 540);
  assert.equal(image.height, 960);
});

test('scene transitions crossfade both scenes over the dark backdrop', async () => {
  const previousScene = {
    narration: 'Previous scene',
    backdrop: { colors: ['#071019', '#142130', '#E5AE69'] },
    code: "ctx.fillStyle = '#F02020'; ctx.fillRect(0, 250, w, 690);",
  };
  const nextScene = {
    narration: 'Next scene',
    backdrop: { colors: ['#071019', '#142130', '#79C5EE'] },
    code: "ctx.fillStyle = '#2040F0'; ctx.fillRect(0, 250, w, 690);",
  };
  const frame = renderVectorSceneFrame(nextScene, 1, 0.25, 1, 90, {
    transitionFrom: {
      scene: previousScene,
      sceneIndex: 0,
      localTime: 0.75,
      duration: 1,
    },
    transitionProgress: 0.5,
  });
  const image = await loadImage(frame);
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  const [red, green, blue] = context.getImageData(270, 480, 1, 1).data;

  assert.ok(red > 40, `Previous scene contribution was lost: ${red}`);
  assert.ok(blue > 40, `Next scene contribution was lost: ${blue}`);
  assert.ok(Math.max(red, green, blue) - Math.min(red, green, blue) > 60, 'Transition frame washed out to gray');
  assert.ok(Math.max(red, green, blue) < 220, 'Transition frame was overexposed');
});

test('a generated scene error or timeout falls back for that scene only', () => {
  const narration = 'Waqt apni kahani badalta hai.';
  const [fallback] = createFallbackPlan(narration, 6, 'dark');
  for (const code of ["throw 'scene failed';", 'while (true) {}']) {
    const brokenScene = { ...fallback, code };
    const fallbackFrame = renderVectorSceneFrame(fallback, 0, 1, 6, 24);
    const recoveredFrame = renderVectorSceneFrame(brokenScene, 0, 1, 6, 24);
    assert.deepEqual(recoveredFrame, fallbackFrame);
  }
});

test('hook text uses three or four complete words without ellipsis or mid-word truncation', () => {
  const hook = normalizeHookText('SOCH BADLO AUR ZINDAGI KO PHIR SE BADLO... EXTRA WORD');

  assert.ok(Array.from(hook).length <= 48);
  assert.ok(hook.split(/\s+/u).length >= 3 && hook.split(/\s+/u).length <= 4);
  assert.doesNotMatch(hook, /\.{3}|…/u);
  assert.equal(normalizeHookText('Soch badlo'), 'Yeh baat jaan lo');
});

test('24-second offline story renders one captioned sequence within the frame and time budgets', async () => {
  const { script, subtitleBeats } = createStory();
  const workDirectory = await mkdtemp(path.join(os.tmpdir(), 'dimag-four-act-vector-'));
  const startedAt = performance.now();
  try {
    const visuals = await createCinematicVisuals({
      script,
      durationSeconds: 24,
      subtitleBeats,
      visualMood: 'dark, atmospheric and suspenseful',
      workDirectory,
      hookText: 'SOCH BADLO',
    });
    const elapsedMs = performance.now() - startedAt;
    const files = await readdir(workDirectory);
    const totalBytes = (await Promise.all(files.map(async (file) => (
      (await stat(path.join(workDirectory, file))).size
    )))).reduce((total, size) => total + size, 0);

    assert.equal(visuals.scenes.length, 1);
    assert.equal(visuals.generatedSceneCode.length, 4);
    assert.equal(visuals.visualMode, 'offline-keyword-fallback');
    assert.equal(visuals.scenes.every(({ overlaysBaked }) => overlaysBaked), true);
    assert.ok(visuals.scenes.every(({ frameRate }) => frameRate === CINEMATIC_FRAME_RATE));
    assert.deepEqual(visuals.scenes.map(({ frameCount }) => frameCount), [192]);
    assert.equal(CINEMATIC_FRAME_WIDTH, 540);
    assert.equal(CINEMATIC_FRAME_HEIGHT, 960);
    assert.equal(files.length, 192);
    assert.ok(totalBytes < 2_000_000, `Temporary frames used ${totalBytes} bytes`);
    assert.ok(files.includes('vector-story-000000.jpg'));
    assert.ok(files.includes('vector-story-000191.jpg'));
    assert.ok(elapsedMs < 15_000, `Synthetic scene render took ${elapsedMs.toFixed(0)}ms`);
    assert.deepEqual(
      visuals.captions.cues.flatMap(({ words }) => words.map(({ text }) => text)),
      subtitleBeats.flatMap(({ text }) => text.split(/\s+/u)),
    );
  } finally {
    await rm(workDirectory, { recursive: true, force: true });
  }
});

test('35-second eight-beat story stays within the 2.8 MB JPEG frame budget', async () => {
  const words = Array.from({ length: 80 }, (_, index) => `story${index}`);
  const script = words.join(' ');
  const subtitleBeats = Array.from({ length: 8 }, (_, index) => ({
    start: index * 4.375,
    end: (index + 1) * 4.375,
    text: words.slice(index * 10, (index + 1) * 10).join(' '),
  }));
  const workDirectory = await mkdtemp(path.join(os.tmpdir(), 'dimag-eight-beat-vector-'));
  try {
    const visuals = await createCinematicVisuals({
      script,
      durationSeconds: 35,
      subtitleBeats,
      visualMood: 'dark, atmospheric and suspenseful',
      workDirectory,
    });

    assert.equal(visuals.generatedSceneCode.length, 8);
    assert.deepEqual(visuals.scenes.map(({ frameCount }) => frameCount), [280]);
    assert.ok(visuals.scenes[0].frameBytes < 2_800_000);
    assert.equal(CINEMATIC_FRAME_WIDTH, 540);
    assert.equal(CINEMATIC_FRAME_HEIGHT, 960);
    assert.equal(CINEMATIC_FRAME_RATE, 8);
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
    assert.match(result.mediaPath, /vector-story-%06d\.jpg$/);
    assert.deepEqual(frames.sort(), [
      'vector-story-000000.jpg',
      'vector-story-000001.jpg',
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
