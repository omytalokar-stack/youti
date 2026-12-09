import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { purgeExpiredTempFiles } from '../services/tempFileCleanupService.js';

test('startup cleanup removes only temp and render files older than 30 minutes', async () => {
  const projectRoot = await mkdtemp(path.join(os.tmpdir(), 'pange-cleanup-'));
  const oldTimestamp = new Date(Date.now() - 31 * 60 * 1000);
  try {
    await mkdir(path.join(projectRoot, 'temp'));
    await mkdir(path.join(projectRoot, 'renders'));
    const oldFrame = path.join(projectRoot, 'temp', 'frame.jpg');
    const oldVideo = path.join(projectRoot, 'renders', 'old.mp4');
    const freshAudio = path.join(projectRoot, 'temp', 'fresh.mp3');
    await Promise.all([
      writeFile(oldFrame, 'old-frame'),
      writeFile(oldVideo, 'old-video'),
      writeFile(freshAudio, 'fresh-audio'),
    ]);
    await Promise.all([
      utimes(oldFrame, oldTimestamp, oldTimestamp),
      utimes(oldVideo, oldTimestamp, oldTimestamp),
    ]);

    const deleted = await purgeExpiredTempFiles(Date.now(), projectRoot);

    assert.deepEqual(deleted, { temp: 1, renders: 1 });
    await assert.rejects(stat(oldFrame), { code: 'ENOENT' });
    await assert.rejects(stat(oldVideo), { code: 'ENOENT' });
    assert.ok((await stat(freshAudio)).isFile());
  } finally {
    await rm(projectRoot, { recursive: true, force: true });
  }
});
