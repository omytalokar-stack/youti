import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getGeminiApiKeys,
  getGeminiTextModels,
  removeUndefinedConfigValues,
  runGeminiWithFallback,
} from '../services/geminiApiKeys.js';

test('Gemini key pool includes both primary and secondary API keys', () => {
  const names = ['GEMINI_API_KEYS', 'GEMINI_API_KEY', 'GEMINI_API_KEY_2'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  try {
    delete process.env.GEMINI_API_KEYS;
    process.env.GEMINI_API_KEY = ' primary-key ';
    process.env.GEMINI_API_KEY_2 = ' secondary-key ';
    assert.deepEqual(getGeminiApiKeys(), ['primary-key', 'secondary-key']);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('Gemini text models use the primary cascade and support an environment override', () => {
  const previous = process.env.GEMINI_TEXT_MODELS;
  try {
    delete process.env.GEMINI_TEXT_MODELS;
    assert.deepEqual(getGeminiTextModels(), [
      'gemini-3.8-flash',
      'gemini-3.5-flash',
      'gemini-3.5-flash-lite',
    ]);

    process.env.GEMINI_TEXT_MODELS = 'custom-fast, custom-safe,custom-fast';
    assert.deepEqual(getGeminiTextModels(), ['custom-fast', 'custom-safe']);
  } finally {
    if (previous === undefined) delete process.env.GEMINI_TEXT_MODELS;
    else process.env.GEMINI_TEXT_MODELS = previous;
  }
});

test('Gemini retries transient 503/504 failures across every configured model and key', async () => {
  for (const status of [503, 504]) {
    const attempts = [];
    const models = ['gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'];
    const apiKeys = ['key-one', 'key-two'];
    await assert.rejects(
      runGeminiWithFallback({
        models,
        apiKeys,
        invoke: async ({ apiKey, model }) => {
          attempts.push({ apiKey, model });
          throw Object.assign(new Error('provider unavailable'), { status });
        },
      }),
      /provider unavailable/,
    );
    assert.equal(attempts.length, models.length * apiKeys.length);
    assert.deepEqual(new Set(attempts.map(({ model }) => model)), new Set(models));
    assert.deepEqual(new Set(attempts.map(({ apiKey }) => apiKey)), new Set(apiKeys));
    assert.equal(new Set(attempts.map(({ apiKey, model }) => `${apiKey}:${model}`)).size, attempts.length);
  }
});

test('Gemini advances after a successful response fails script-format validation', async () => {
  const attempts = [];
  const result = await runGeminiWithFallback({
    models: ['gemini-fast', 'gemini-lite'],
    apiKeys: ['key-one', 'key-two'],
    invoke: async ({ apiKey, model }) => {
      attempts.push({ apiKey, model });
      return { valid: model === 'gemini-lite' };
    },
    validateResponse: (response) => {
      if (!response.valid) throw new Error('script format is invalid');
      return 'validated script';
    },
  });

  assert.equal(result.model, 'gemini-lite');
  assert.equal(result.value, 'validated script');
  assert.deepEqual(attempts.map(({ model }) => model), ['gemini-fast', 'gemini-lite']);
});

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
