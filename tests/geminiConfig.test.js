import assert from 'node:assert/strict';
import test from 'node:test';
import {
  getGeminiApiKeys,
  getGeminiTextModels,
  normalizeGeminiGenerationConfig,
  removeUndefinedConfigValues,
  runGeminiWithFallback,
} from '../services/geminiApiKeys.js';

test('Gemini key pool includes five ordered API keys and the configured pool', () => {
  const names = [
    'GEMINI_API_KEYS',
    'GEMINI_API_KEY',
    'GEMINI_API_KEY_2',
    'GEMINI_API_KEY_3',
    'GEMINI_API_KEY_4',
    'GEMINI_API_KEY_5',
  ];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  try {
    process.env.GEMINI_API_KEYS = ' pool-key, secondary-key ';
    process.env.GEMINI_API_KEY = ' primary-key ';
    process.env.GEMINI_API_KEY_2 = ' secondary-key ';
    process.env.GEMINI_API_KEY_3 = ' third-key ';
    process.env.GEMINI_API_KEY_4 = ' fourth-key ';
    process.env.GEMINI_API_KEY_5 = ' fifth-key ';
    assert.deepEqual(getGeminiApiKeys(), [
      'primary-key',
      'secondary-key',
      'third-key',
      'fourth-key',
      'fifth-key',
      'pool-key',
    ]);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('Gemini key fallback rotates through all five numbered keys in order', async () => {
  const names = [
    'GEMINI_API_KEYS',
    'GEMINI_API_KEY',
    'GEMINI_API_KEY_2',
    'GEMINI_API_KEY_3',
    'GEMINI_API_KEY_4',
    'GEMINI_API_KEY_5',
  ];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  const attempts = [];
  try {
    delete process.env.GEMINI_API_KEYS;
    for (const [index, name] of names.slice(1).entries()) {
      process.env[name] = `key-${index + 1}`;
    }

    await assert.rejects(
      runGeminiWithFallback({
        models: ['gemini-fast'],
        invoke: async ({ apiKey }) => {
          attempts.push(apiKey);
          throw Object.assign(new Error('key unavailable'), { status: 401 });
        },
      }),
      /key unavailable/u,
    );

    assert.deepEqual(attempts, ['key-1', 'key-2', 'key-3', 'key-4', 'key-5']);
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
      'gemini-3.5-flash-lite',
      'gemini-3.8-flash',
    ]);

    process.env.GEMINI_TEXT_MODELS = 'custom-fast, custom-safe,custom-fast';
    assert.deepEqual(getGeminiTextModels(), ['custom-fast', 'custom-safe']);

    process.env.GEMINI_TEXT_MODELS = 'gemini-3.8-flash, custom-fast, gemini-3.5-flash-lite';
    assert.deepEqual(getGeminiTextModels(), [
      'gemini-3.5-flash-lite',
      'gemini-3.8-flash',
      'custom-fast',
    ]);
  } finally {
    if (previous === undefined) delete process.env.GEMINI_TEXT_MODELS;
    else process.env.GEMINI_TEXT_MODELS = previous;
  }
});

test('Gemini retries transient provider failures across every configured model and key', async () => {
  for (const status of [429, 500, 502, 503, 504]) {
    const attempts = [];
    const models = ['gemini-3.8-flash', 'gemini-3.5-flash-lite'];
    const apiKeys = ['key-one', 'key-two', 'key-three', 'key-four', 'key-five'];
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

test('Gemini retries common network timeout and nested transport errors across the full key/model pool', async () => {
  for (const error of [
    Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('fetch failed'), {
      cause: Object.assign(new Error('connect timeout'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
    }),
  ]) {
    const attempts = [];
    await assert.rejects(
      runGeminiWithFallback({
        models: ['gemini-lite', 'gemini-flash'],
        apiKeys: ['key-one', 'key-two', 'key-three'],
        invoke: async ({ apiKey, model }) => {
          attempts.push(`${apiKey}:${model}`);
          throw error;
        },
      }),
      /timed out|fetch failed/iu,
    );
    assert.equal(attempts.length, 6);
    assert.equal(new Set(attempts).size, attempts.length);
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

test('Gemini fallback ignores premature retry caps and visits every key/model pair', async () => {
  const attempts = [];
  await assert.rejects(
    runGeminiWithFallback({
      models: ['gemini-fast', 'gemini-lite'],
      apiKeys: ['key-one', 'key-two'],
      maxRetries: 1,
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

test('Gemini 3.5 generation config omits deprecated sampling parameters', () => {
  assert.deepEqual(
    normalizeGeminiGenerationConfig({
      temperature: 0.6,
      topP: 0.9,
      topK: 40,
      candidateCount: 2,
      maxOutputTokens: 4096,
      responseMimeType: 'application/json',
    }, 'gemini-3.5-flash-lite'),
    {
      maxOutputTokens: 4096,
      responseMimeType: 'application/json',
    },
  );
  assert.deepEqual(
    normalizeGeminiGenerationConfig({ temperature: 0.6 }, 'gemini-2.0-flash'),
    { temperature: 0.6 },
  );
});
