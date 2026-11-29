import assert from 'node:assert/strict';
import test from 'node:test';
import BrainMemory from '../models/BrainMemory.js';

test('channel upload visibility defaults to private and rejects other modes', async () => {
  const memory = new BrainMemory({ channelId: 'channel-privacy-test' });
  assert.equal(memory.publishPrivacy, 'private');
  await memory.validate();

  memory.publishPrivacy = 'unlisted';
  await assert.rejects(memory.validate(), /publishPrivacy/);
});
