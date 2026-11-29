import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { access, mkdir, rm, rmdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import app from '../server.js';

test('preview validates channel IDs and serves MP4s without cache with ranges and downloads', async (t) => {
  const rendersDirectory = path.join(process.cwd(), 'renders');
  let createdDirectory = false;
  try {
    await access(rendersDirectory);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(rendersDirectory, { recursive: true });
    createdDirectory = true;
  }

  const fileName = `preview-test-${randomUUID()}.mp4`;
  const filePath = path.join(rendersDirectory, fileName);
  await writeFile(filePath, Buffer.from('test-video-bytes'));
  const server = createServer(app);
  t.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
    await rm(filePath, { force: true });
    if (createdDirectory) {
      try {
        await rmdir(rendersDirectory);
      } catch (error) {
        if (error.code !== 'ENOTEMPTY') throw error;
      }
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const serverUrl = `http://127.0.0.1:${address.port}`;
  const videoUrl = `${serverUrl}/renders/${fileName}`;
  const invalidPreview = await fetch(`${serverUrl}/api/brain/preview`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ channelId: 123 }),
  });
  assert.equal(invalidPreview.status, 400);
  assert.match((await invalidPreview.json()).error, /channelId must be a non-empty string/);

  const rangeResponse = await fetch(videoUrl, { headers: { Range: 'bytes=0-3' } });

  assert.equal(rangeResponse.status, 206);
  assert.equal(rangeResponse.headers.get('cache-control'), 'no-store');
  assert.equal(rangeResponse.headers.get('content-type'), 'video/mp4');
  assert.equal(await rangeResponse.text(), 'test');

  const downloadResponse = await fetch(`${videoUrl}?download=1`);
  assert.equal(downloadResponse.status, 200);
  assert.match(downloadResponse.headers.get('content-disposition'), /attachment; filename="short_output\.mp4"/);
  assert.equal(downloadResponse.headers.get('cache-control'), 'no-store');
});
