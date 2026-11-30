import assert from 'node:assert/strict';
import test from 'node:test';
import { runPublishStage } from '../services/publishStage.js';
import { normalizeYouTubeUploadError } from '../services/youtubeUploadService.js';

test('upload-limit errors clearly advise when it is safe to retry', async () => {
  const providerError = Object.assign(
    new Error('The user has exceeded the number of videos they may upload.'),
    { status: 400 },
  );
  providerError.cause = {
    errors: [{ reason: 'uploadLimitExceeded' }],
  };

  const normalizedError = normalizeYouTubeUploadError(providerError);

  assert.equal(normalizedError.statusCode, 429);
  assert.equal(normalizedError.cause, providerError);
  await assert.rejects(
    runPublishStage('uploading-to-youtube', async () => {
      throw normalizedError;
    }),
    (error) => {
      assert.equal(error.statusCode, 429);
      assert.equal(error.publicMessage, 'YouTube daily upload limit reached for this channel. Try again after 24 hours.');
      return true;
    },
  );
});

test('unrelated YouTube upload errors are preserved unchanged', () => {
  const providerError = new Error('Invalid video metadata.');

  assert.equal(normalizeYouTubeUploadError(providerError), providerError);
});

test('YouTube upload-limit wording maps to the exact public 429 message', () => {
  const normalizedError = normalizeYouTubeUploadError(
    new Error('The request exceeded the number of videos they may upload.'),
  );

  assert.equal(normalizedError.statusCode, 429);
  assert.equal(
    normalizedError.message,
    'YouTube daily upload limit reached for this channel. Try again after 24 hours.',
  );
});
