import assert from 'node:assert/strict';
import test from 'node:test';
import { createGeminiTtsRequest } from '../services/ttsService.js';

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
