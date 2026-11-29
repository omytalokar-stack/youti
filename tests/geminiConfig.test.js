import assert from 'node:assert/strict';
import test from 'node:test';
import { removeUndefinedConfigValues, runGeminiWithFallback } from '../services/geminiApiKeys.js';

test('Gemini fallback cycles models and keys without passing an undefined model', async () => {
  const attempts = [];
  await assert.rejects(
    runGeminiWithFallback({
      models: ['gemini-fast', 'gemini-lite'],
      apiKeys: ['key-one', 'key-two'],
      maxRetries: 3,
      invoke: async ({ apiKey, model }) => {
        attempts.push({ apiKey, model });
        throw Object.assign(new Error('model unavailable'), { status: 404 });
      },
    }),
    /model unavailable/,
  );

  assert.equal(attempts.length, 4);
  assert.ok(attempts.every(({ apiKey, model }) => apiKey && model));
  assert.deepEqual(new Set(attempts.map(({ model }) => model)), new Set(['gemini-fast', 'gemini-lite']));
  assert.equal(new Set(attempts.map(({ apiKey, model }) => `${apiKey}:${model}`)).size, 4);
});

test('Gemini request configuration omits null and undefined values at every depth', () => {
  const config = removeUndefinedConfigValues({
    responseSchema: {
      type: 'OBJECT',
      properties: {
        defined: { type: 'STRING' },
        omitted: undefined,
        nullable: null,
      },
    },
    generationConfig: [undefined, null, { temperature: 0.4, stopSequences: undefined }],
    nullable: null,
  });

  assert.deepEqual(config, {
    responseSchema: {
      type: 'OBJECT',
      properties: {
        defined: { type: 'STRING' },
      },
    },
    generationConfig: [{ temperature: 0.4 }],
  });
  assert.deepEqual(removeUndefinedConfigValues({ responseSchema: undefined }), {});
  assert.equal(removeUndefinedConfigValues(null), undefined);
});
