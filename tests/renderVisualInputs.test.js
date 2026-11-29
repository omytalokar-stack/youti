import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSceneVideoFilter, buildVisualInputLayout } from '../services/renderService.js';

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

test('AI still scenes use a moving crop instead of per-frame zoom scaling', () => {
  const filter = buildSceneVideoFilter({ mediaType: 'image', cameraMotion: true }, 2, '4.500');

  assert.match(filter, /^\[2:v\]crop=720:1280:/);
  assert.match(filter, /,setsar=1,trim=duration=4\.500/);
  assert.doesNotMatch(filter, /scale=|zoompan/);
});

test('static fallback scenes avoid expensive per-frame camera motion', () => {
  const filter = buildSceneVideoFilter({ mediaType: 'image' }, 0, '4.500');

  assert.match(filter, /^\[0:v\]crop=720:1280,setsar=1/);
  assert.doesNotMatch(filter, /sin\(|cos\(|zoompan/);
});

test('video fallback scenes are normalized before the same moving crop', () => {
  const filter = buildSceneVideoFilter({ mediaType: 'video' }, 1, '5.000');

  assert.match(filter, /scale=792:1408:force_original_aspect_ratio=increase,crop=792:1408,fps=24,crop=720:1280/);
  assert.match(filter, /,setsar=1,trim=duration=5\.000/);
  assert.doesNotMatch(filter, /sin\(|cos\(/);
});
