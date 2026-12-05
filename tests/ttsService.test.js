import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createGeminiTtsRequest,
  generateEdgeTtsVoiceoverWithRetry,
  prepareEdgeTtsText,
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
            style: 'energetic, expressive Hindi/Hinglish storytelling; warm and conversational, with varied pacing, dramatic pauses, and clear emphasis on the curiosity hook and twist',
          }],
        }],
      }],
      response_format: { type: 'audio' },
      generation_config: {
        speech_config: [{ voice: 'Kore' }],
      },
    },
  );
});

test('Gemini 2.5 Flash TTS uses the GenerateContent single-voice audio config', () => {
  assert.deepEqual(
    createGeminiTtsRequest('gemini-2.5-flash-preview-tts', 'नमस्ते, यह एक कहानी है।', 'Charon'),
    {
      model: 'gemini-2.5-flash-preview-tts',
      contents: [{ parts: [{ text: 'नमस्ते, यह एक कहानी है।' }] }],
      config: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: 'Charon' },
          },
        },
        systemInstruction: 'Speak the supplied Hindi or Hinglish narration in a lively, expressive, conversational storytelling voice. Vary pace naturally, emphasize curiosity and the final reveal, and keep every spoken word clear.',
      },
    },
  );
});

test('Edge TTS input escapes narration and inserts natural sentence pauses', () => {
  assert.equal(
    prepareEdgeTtsText('Ruko! A < B & C, phir bolo.'),
    'Ruko! <break time="240ms"/> A &lt; B &amp; C, <break time="110ms"/> phir bolo. <break time="240ms"/>',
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
