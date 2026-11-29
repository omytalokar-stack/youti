import assert from 'node:assert/strict';
import test from 'node:test';
import { generateCinematicSceneCode } from '../services/geminiService.js';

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
