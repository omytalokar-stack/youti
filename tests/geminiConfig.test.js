import assert from 'node:assert/strict';
import test from 'node:test';
import { removeUndefinedConfigValues } from '../services/geminiApiKeys.js';

test('Gemini request configuration omits undefined nested keys and array entries', () => {
  const config = removeUndefinedConfigValues({
    responseSchema: {
      type: 'OBJECT',
      properties: {
        defined: { type: 'STRING' },
        omitted: undefined,
      },
    },
    generationConfig: [undefined, { temperature: 0.4, stopSequences: undefined }],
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
    nullable: null,
  });
});
