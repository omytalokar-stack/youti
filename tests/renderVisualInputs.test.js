import assert from 'node:assert/strict';
import test from 'node:test';
import { buildVisualInputLayout } from '../services/renderService.js';

test('buildVisualInputLayout assigns extra FFmpeg inputs only to video-polish overlays', () => {
  const layout = buildVisualInputLayout([
    { mediaType: 'image' },
    { mediaType: 'video', polishPath: 'video-polish-1.png' },
    { mediaType: 'image' },
    { mediaType: 'video', polishPath: 'video-polish-2.png' },
  ]);

  assert.deepEqual([...layout.overlayInputIndices], [[1, 4], [3, 5]]);
  assert.equal(layout.captionInputIndex, 6);
});

test('buildVisualInputLayout places captions directly after scene inputs when no overlays are needed', () => {
  const layout = buildVisualInputLayout([
    { mediaType: 'image' },
    { mediaType: 'image' },
  ]);

  assert.deepEqual([...layout.overlayInputIndices], []);
  assert.equal(layout.captionInputIndex, 2);
});
