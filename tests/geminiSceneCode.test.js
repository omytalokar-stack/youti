import assert from 'node:assert/strict';
import test from 'node:test';
import {
  generateCinematicSceneCode,
  normalizeStoryboardBeats,
} from '../services/geminiService.js';

test('storyboard normalization repairs optional metadata while preserving exact beat narration', () => {
  const narrationSegments = Array.from({ length: 8 }, (_, index) => ({
    start: index * 4,
    end: (index + 1) * 4,
    narration: `Beat ${index + 1} narration`,
  }));
  const response = {
    storyboard: narrationSegments.map(({ narration }, index) => ({
      narration: ` ${narration} `,
      action: `Show the action for beat ${index + 1}.`,
      camera: 'slow push in',
      ...(index === 0 ? {
        colors: {
          bgDark: '#101820',
          midAccent: '#29445A',
          brightHighlight: '#F3C969',
        },
      } : {}),
    })),
  };

  const normalized = normalizeStoryboardBeats(response, narrationSegments);

  assert.equal(normalized.length, 8);
  assert.deepEqual(normalized[0], {
    start: 0,
    end: 4,
    spokenSegment: 'Beat 1 narration',
    attentionHook: 'pattern_interrupt_zoom',
    visualAction: 'Show the action for beat 1.',
    cameraMotion: 'slow_push_in',
    palette: ['#101820', '#29445A', '#F3C969'],
  });
  assert.deepEqual(normalized[1].palette, ['#111827', '#344A67', '#79C5EE']);
  assert.equal(normalized.every((beat) => beat.palette.length === 3), true);
});

test('storyboard normalization accepts nested storyboard payloads', () => {
  const narrationSegments = [{ start: 0, end: 4, narration: 'one beat' }];
  const normalized = normalizeStoryboardBeats({
    storyboard: { beats: [{ narration: 'one beat' }] },
  }, narrationSegments);

  assert.equal(normalized[0].spokenSegment, 'one beat');
});

test('storyboard normalization rejects missing beats and altered narration', () => {
  const narrationSegments = [
    { start: 0, end: 4, narration: 'first beat' },
    { start: 4, end: 8, narration: 'second beat' },
  ];

  assert.equal(normalizeStoryboardBeats({ beats: [{}] }, narrationSegments), null);
  assert.equal(normalizeStoryboardBeats({
    beats: [{ spokenSegment: 'changed first beat' }, {}],
  }, narrationSegments), null);
});

test('scene-code generation falls back cleanly when Gemini credentials are unavailable', async () => {
  const keyNames = ['GEMINI_API_KEY', 'GEMINI_API_KEY_2', 'GEMINI_API_KEYS'];
  const previousValues = new Map(keyNames.map((name) => [name, process.env[name]]));
  for (const name of keyNames) delete process.env[name];

  try {
    const subtitleBeats = [
      { start: 0, end: 6, text: 'Ek baar apni aadat ko dekho.' },
      { start: 6, end: 12, text: 'Chhoti khushi dimaag ko kheenchti hai.' },
      { start: 12, end: 18, text: 'Rukna tumhe naya raasta dikhata hai.' },
      { start: 18, end: 24, text: 'Phir tum apni manzil chun sakte ho.' },
    ];
    const sceneCode = await generateCinematicSceneCode({
      script: subtitleBeats.map(({ text }) => text).join(' '),
      durationSeconds: 24,
      subtitleBeats,
    });

    assert.equal(sceneCode, null);
  } finally {
    for (const [name, value] of previousValues) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
