import assert from 'node:assert/strict';
import test from 'node:test';
import { CINEMATIC_FRAME_RATE } from '../services/cinematicVisualService.js';
import {
  buildVectorRenderCommand,
  buildSceneClipCommand,
  buildSceneClipOutputOptions,
  buildSceneVideoFilter,
  generateSceneCodeWithFallback,
} from '../services/renderService.js';

test('scene-code generation failures use the keyword-driven fallback instead of aborting render', async () => {
  const script = 'Dimaag waqt ka jaal pehchanta hai.';
  const subtitleBeats = [{ start: 0, end: 4, text: script }];
  let receivedSceneSeed;
  const sceneCode = await generateSceneCodeWithFallback({
    script,
    durationSeconds: 4,
    subtitleBeats,
    sceneSeed: 'test-video-seed',
    visualMood: 'dark and suspenseful',
    requestSceneCode: async ({ sceneSeed }) => {
      receivedSceneSeed = sceneSeed;
      throw new Error('all Gemini models failed');
    },
  });

  assert.equal(receivedSceneSeed, 'test-video-seed');
  assert.equal(sceneCode.length, 1);
  assert.equal(sceneCode[0].narration, script);
  assert.equal(sceneCode[0].code, null);
  assert.ok(!('composition' in sceneCode[0]));
});

test('scene clip commands explicitly map the labeled video output', () => {
  const command = buildSceneClipCommand({
    scene: { mediaPath: 'scene.png', mediaType: 'image' },
    index: 0,
    sceneDuration: 4.5,
    subtitlePath: 'captions.ass',
  });
  const argumentsList = command._getArguments();
  const mapIndex = argumentsList.lastIndexOf('-map');

  assert.deepEqual(argumentsList.slice(mapIndex, mapIndex + 2), ['-map', '[vout]']);
});

test('pre-rendered vector frames skip expensive per-frame FFmpeg filters', () => {
  const command = buildSceneClipCommand({
    scene: {
      mediaPath: 'vector-story-%06d.jpg',
      mediaType: 'frames',
      frameRate: CINEMATIC_FRAME_RATE,
      overlaysBaked: true,
    },
    index: 0,
    sceneDuration: 24,
  });
  const argumentsList = command._getArguments();

  assert.ok(argumentsList.includes(String(CINEMATIC_FRAME_RATE)));
  assert.ok(argumentsList.includes('ultrafast'));
  assert.ok(!argumentsList.includes('-filter_complex'));
});

test('scene clips use a bounded encode duration and the low-cost H.264 preset', () => {
  const options = buildSceneClipOutputOptions(4.5);

  assert.deepEqual(options.slice(options.indexOf('-t'), options.indexOf('-r')), ['-t', '4.500']);
  assert.equal(options[options.indexOf('-r') + 1], String(CINEMATIC_FRAME_RATE));
  assert.ok(options.includes('ultrafast'));
  assert.ok(options.includes('400k'));
  assert.ok(options.includes('1'));
  assert.throws(() => buildSceneClipOutputOptions(0), /positive finite number/);
});

test('still scenes use simple crop and ASS filters without a concat or caption atlas graph', () => {
  const filter = buildSceneVideoFilter(
    { mediaType: 'image', cameraMotion: true },
    2,
    4.5,
    'captions.ass',
  ).join(';');

  assert.match(filter, /^\[0:v\]crop=720:1280:/);
  assert.match(filter, /trim=duration=4\.500/);
  assert.match(filter, /ass=filename='.*captions\.ass'/);
  assert.match(filter, /format=yuv420p\[vout\]/);
  assert.doesNotMatch(filter, /concat=|if\(between\(t,/);
});

test('static fallback scenes avoid expensive per-frame camera motion', () => {
  const filter = buildSceneVideoFilter(
    { mediaType: 'image' },
    0,
    4.5,
    'captions.ass',
  ).join(';');

  assert.match(filter, /^\[0:v\]crop=720:1280,setsar=1/);
  assert.doesNotMatch(filter, /sin\(|cos\(|zoompan/);
});

test('vector frame sequences keep the 8fps keyframe rate during scene encoding', () => {
  const scene = {
    mediaPath: 'vector-scene-%06d.jpg',
    mediaType: 'frames',
    frameRate: 8,
    cameraMotion: true,
  };
  const command = buildSceneClipCommand({
    scene,
    index: 1,
    sceneDuration: 4,
    subtitlePath: 'captions.ass',
  });
  const argumentsList = command._getArguments();
  const frameRateIndex = argumentsList.indexOf('-framerate');
  const filter = buildSceneVideoFilter(scene, 1, 4, 'captions.ass').join(';');

  assert.deepEqual(argumentsList.slice(frameRateIndex, frameRateIndex + 4), [
    '-framerate',
    '8',
    '-start_number',
    '0',
  ]);
  assert.match(
    filter,
    new RegExp(`^\\[0:v\\]scale=720:1280:flags=fast_bilinear,fps=${CINEMATIC_FRAME_RATE},crop=720:1280:`),
  );
  assert.match(filter, /format=yuv420p\[vout\]/);
});

test('vector scenes and mixed audio are encoded together in one bounded FFmpeg pass', () => {
  const scenes = [{
    mediaPath: 'vector-story-%06d.jpg',
    mediaType: 'frames',
    frameRate: CINEMATIC_FRAME_RATE,
    overlaysBaked: true,
    start: 0,
    end: 24,
  }];
  const command = buildVectorRenderCommand({
    scenes,
    voiceoverPath: 'voiceover.mp3',
    backgroundMusic: 'ambient.mp3',
    voiceoverTempo: 1,
    durationSeconds: 24,
  });
  const argumentsList = command._getArguments();
  const filterIndex = argumentsList.indexOf('-filter_complex');
  const filter = argumentsList[filterIndex + 1];

  assert.equal(argumentsList.filter((argument) => argument === '-i').length, 3);
  assert.equal(argumentsList.filter((argument) => argument === '-framerate').length, 1);
  assert.match(filter, /\[0:v\]trim=duration=24\.000,setpts=PTS-STARTPTS,setsar=1,format=yuv420p\[vout\]/);
  assert.doesNotMatch(filter, /concat=/);
  assert.match(filter, /volume=0\.12\[bgm\]/);
  assert.match(filter, /\[voice\]\[bgm\]amix=inputs=2:duration=first/);
  assert.deepEqual(argumentsList.slice(argumentsList.indexOf('-map'), argumentsList.indexOf('-map') + 4), [
    '-map', '[vout]', '-map', '[aout]',
  ]);
  assert.equal(argumentsList[argumentsList.indexOf('-r') + 1], String(CINEMATIC_FRAME_RATE));
  assert.equal(argumentsList[argumentsList.indexOf('-c:v') + 1], 'libx264');
  assert.equal(argumentsList[argumentsList.indexOf('-preset') + 1], 'ultrafast');
  assert.equal(argumentsList[argumentsList.indexOf('-b:v') + 1], '400k');
  assert.equal(argumentsList[argumentsList.indexOf('-maxrate') + 1], '450k');
  assert.equal(argumentsList[argumentsList.indexOf('-b:a') + 1], '64k');
  assert.equal(argumentsList[argumentsList.indexOf('-t') + 1], '24');
});

test('combined vector encoding retains hook SFX and rejects non-vector scene inputs', () => {
  const scenes = [{
    mediaPath: 'vector-scene-%06d.jpg',
    mediaType: 'frames',
    frameRate: CINEMATIC_FRAME_RATE,
    overlaysBaked: true,
    start: 0,
    end: 6,
  }];
  const command = buildVectorRenderCommand({
    scenes,
    voiceoverPath: 'voiceover.mp3',
    backgroundMusic: 'ambient.mp3',
    soundEffect: 'hook.wav',
    voiceoverTempo: 1.02,
    durationSeconds: 6,
  });
  const argumentsList = command._getArguments();
  const filter = argumentsList[argumentsList.indexOf('-filter_complex') + 1];

  assert.equal(argumentsList.filter((argument) => argument === '-i').length, 4);
  assert.match(filter, /\[3:a\].*atrim=duration=1\.5.*volume=0\.85\[sfx\]/);
  assert.match(filter, /\[voice\]\[bgm\]\[sfx\]amix=inputs=3/);
  assert.match(filter, /atempo=1\.020000/);
  assert.throws(() => buildVectorRenderCommand({
    scenes: [{ mediaPath: 'scene.png', mediaType: 'image', start: 0, end: 6 }],
    voiceoverPath: 'voiceover.mp3',
    backgroundMusic: 'ambient.mp3',
    voiceoverTempo: 1,
    durationSeconds: 6,
  }), /contiguous baked frame sequence/);
});

test('stock video scenes normalize before the moving crop and preserve the first-scene hook card', () => {
  const filter = buildSceneVideoFilter(
    { mediaType: 'video', polishPath: 'polish.png' },
    0,
    5,
    'captions.ass',
    'hook.txt',
  ).join(';');

  assert.match(
    filter,
    new RegExp(`scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,fps=${CINEMATIC_FRAME_RATE},crop=720:1280`),
  );
  assert.match(filter, /\[base\]\[1:v\]overlay/);
  assert.match(filter, /ass=filename='.*captions\.ass'/);
  assert.match(filter, /drawtext=.*hook\.txt/);
  assert.doesNotMatch(filter, /concat=|if\(between\(t,/);
});
