import assert from 'node:assert/strict';
import test from 'node:test';
import {
  generateAutomatedShort,
  validateAutomatedShortResponse,
} from '../services/geminiService.js';

function createValidResponse() {
  const opening = 'Kya tumne khamoshi ka raaz dekha?';
  const middle = Array.from({ length: 60 }, (_, index) => `kahani${index}`).join(' ');
  const script = `${opening} ${middle}. ${opening}`;
  const words = script.split(/\s+/);
  return {
    text: JSON.stringify({
      hook: 'Khamoshi ka raaz',
      script,
      title: 'Khamoshi Ka Raaz',
      description: 'Dark psychology Hindi\nHuman behavior\nEk chhoti kahani\nNaya nazariya\n#Shorts #PsychologyFacts #HindiFacts #Mindset #ChanakyaNiti',
      tags: Array.from({ length: 12 }, (_, index) => `psychology hindi ${index}`),
      subtitleBeats: Array.from({ length: 8 }, (_, index) => ({
        start: index * 4,
        end: (index + 1) * 4,
        text: words.slice(index * 9, (index + 1) * 9).join(' '),
        highlightedWord: words[(index + 1) * 9 - 1].replace(/[.,!?।]+$/u, ''),
      })),
    }),
  };
}

test('script validation accepts 65-85 words split into eight exact, continuous 25-35s beats', () => {
  const generated = validateAutomatedShortResponse(createValidResponse());

  assert.equal(generated.script.split(/\s+/).length, 72);
  assert.equal(generated.subtitleBeats.length, 8);
  assert.equal(generated.subtitleBeats.at(-1).end, 32);
  assert.equal(generated.subtitleBeats.map(({ text }) => text).join(' '), generated.script);
});

test('script validation rejects a missing micro-beat', () => {
  const response = createValidResponse();
  const generated = JSON.parse(response.text);
  generated.subtitleBeats.pop();
  response.text = JSON.stringify(generated);

  assert.throws(() => validateAutomatedShortResponse(response), /required video format/);
});

test('offline script generation identifies its source for the publish response', async () => {
  const keyNames = [
    'GEMINI_API_KEY',
    'GEMINI_API_KEY_2',
    'GEMINI_API_KEY_3',
    'GEMINI_API_KEY_4',
    'GEMINI_API_KEY_5',
    'GEMINI_API_KEYS',
  ];
  const previous = new Map(keyNames.map((name) => [name, process.env[name]]));
  try {
    for (const name of keyNames) delete process.env[name];
    const result = await generateAutomatedShort({ save: async () => {} }, {}, []);
    assert.equal(result.scriptSource, 'offline-fallback');
    assert.ok(result.script.length > 0);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
