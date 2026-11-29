import assert from 'node:assert/strict';
import test from 'node:test';
import { generateCinematicSceneCode } from '../services/geminiService.js';

test('scene-code generation falls back cleanly when Gemini credentials are unavailable', async () => {
  const keyNames = ['GEMINI_API_KEY', 'GEMINI_API_KEY_2', 'GEMINI_API_KEYS'];
  const previousValues = new Map(keyNames.map((name) => [name, process.env[name]]));
  for (const name of keyNames) delete process.env[name];

  try {
    const sceneCode = await generateCinematicSceneCode({
      script: 'Dimaag waqt ka jaal pehchanta hai.',
      durationSeconds: 4,
      subtitleBeats: [{ start: 0, end: 4, text: 'Dimaag waqt ka jaal pehchanta hai.' }],
    });

    assert.equal(sceneCode, null);
  } finally {
    for (const [name, value] of previousValues) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
