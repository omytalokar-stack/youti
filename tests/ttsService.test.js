import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createGeminiTtsRequest,
  generateEdgeTtsVoiceoverWithRetry,
  shouldFallbackToEdgeTts,
} from '../services/ttsService.js';

test('Gemini TTS request uses the audio Interactions API input shape', () => {
  assert.deepEqual(
    createGeminiTtsRequest('gemini-3.8-flash-tts', 'नमस्ते, यह एक कहानी है।', 'Kore'),
    {
      model: 'gemini-3.8-flash-tts',
      input: [{
        type: 'user_input',
        content: [{
          type: 'text',
          text: 'नमस्ते, यह एक कहानी है।',
          annotations: [{
            type: 'speech_metadata',
            speaker: 'Narrator',
            style: 'clear, natural Hindi narration',
          }],
        }],
      }],
      response_format: { type: 'audio' },
      generation_config: {
        speech_config: {
          speakers: [{ speaker: 'Narrator', voice: 'Kore' }],
        },
      },
    },
  );
});

test('Edge TTS retries once when the synthesis stream closes early', async () => {
  let attempts = 0;
  const outputPath = await generateEdgeTtsVoiceoverWithRetry(
    'नमस्ते',
    'voiceover.mp3',
    async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error('Stream closed before the synthesis completed (no turn.end received).');
      }
      return 'voiceover.mp3';
    },
  );

  assert.equal(attempts, 2);
  assert.equal(outputPath, 'voiceover.mp3');
});

test('Edge TTS does not retry non-stream errors', async () => {
  let attempts = 0;
  await assert.rejects(
    generateEdgeTtsVoiceoverWithRetry('नमस्ते', 'voiceover.mp3', async () => {
      attempts += 1;
      throw new Error('Edge TTS authentication failed.');
    }),
    /authentication failed/u,
  );
  assert.equal(attempts, 1);
});

test('Gemini TTS request/model/service failures use Edge TTS fallback', () => {
  for (const status of [400, 404, 429, 503, 504]) {
    assert.equal(
      shouldFallbackToEdgeTts(Object.assign(new Error('Gemini TTS failed'), { status })),
      true,
    );
  }
  assert.equal(shouldFallbackToEdgeTts(Object.assign(new Error('Unauthorized'), { status: 401 })), false);
});
