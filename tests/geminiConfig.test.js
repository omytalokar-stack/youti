import assert from 'node:assert/strict';
import test from 'node:test';
import { removeUndefinedConfigValues } from '../services/geminiApiKeys.js';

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
