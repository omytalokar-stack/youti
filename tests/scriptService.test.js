import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  countSpokenWords,
  formatRecentVideoTopics,
  generateFallbackShort,
  selectTopicDirection,
  TOPIC_CATEGORIES,
} from '../services/scriptService.js';

test('topic directions select a category and a sub-niche', () => {
  assert.deepEqual(selectTopicDirection(() => 0), {
    category: 'Dark Psychology',
    subNiche: 'cognitive biases',
  });
  assert.deepEqual(TOPIC_CATEGORIES.map(({ name }) => name), [
    'Dark Psychology',
    'Human Psychology',
    'Chanakya Niti',
    'Success Mindset',
  ]);
});

test('recent video history includes titles, topics, and tags for prompt context', () => {
  assert.equal(
    formatRecentVideoTopics([{ title: 'Moon Mystery', topic: 'lunar distance', tags: ['moon', 'space'] }]),
    '- Moon Mystery (topic/hook: lunar distance) [tags: moon, space]',
  );
  assert.match(formatRecentVideoTopics([]), /No recently published videos/);
});

test('fallback scripts come from a diverse pool and do not repeat consecutively', async () => {
  const memory = {
    lastFallbackScriptIndex: -1,
    async save() {},
  };
  const first = await generateFallbackShort(memory, () => 0);
  const firstIndex = memory.lastFallbackScriptIndex;
  const second = await generateFallbackShort(memory, () => 0);

  assert.notEqual(memory.lastFallbackScriptIndex, firstIndex);
  assert.notEqual(second.title, first.title);
  assert.ok([first, second].every(({ title }) =>
    /psychology|khamoshi|chanakya|habit|bias/iu.test(title),
  ));
  assert.equal(first.subtitleBeats.map(({ text }) => text).join(' '), first.script);
  assert.ok(countSpokenWords(first.script) >= 58 && countSpokenWords(first.script) <= 67);
  assert.equal(first.subtitleBeats.at(-1).end, 18 + ((countSpokenWords(first.script) - 50) / 20) * 6);
  assert.equal(first.subtitleBeats[0].end, 2);
  assert.ok(first.subtitleBeats.every(({ start, end }) => start >= 0 && end <= 24 && end > start));
  assert.ok([first, second].every(({ hook }) => {
    const words = hook.trim().split(/\s+/u);
    return words.length >= 3 && words.length <= 4 && Array.from(hook).length <= 24;
  }));
  const opening = first.script.match(/[^.!?।]+[.!?।]?/u)[0].trim();
  assert.ok(first.script.endsWith(opening));
});

test('default fallback selection randomizes without repeating the previous fallback', async () => {
  const memory = {
    lastFallbackScriptIndex: -1,
    async save() {},
  };
  let previousTitle = '';

  for (let selection = 0; selection < 6; selection += 1) {
    const fallback = await generateFallbackShort(memory);
    assert.notEqual(fallback.title, previousTitle);
    previousTitle = fallback.title;
  }
});

test('fallback selection excludes the last five saved scripts and recent video titles', async () => {
  const memory = {
    lastFallbackScriptIndex: -1,
    recentFallbackScripts: [],
    async save() {},
  };
  const usedFallbacks = [];
  for (let selection = 0; selection < 5; selection += 1) {
    usedFallbacks.push(await generateFallbackShort(memory, () => 0));
  }

  assert.equal(memory.recentFallbackScripts.length, 5);
  const next = await generateFallbackShort(memory, () => 0);
  assert.ok(usedFallbacks.every(({ title, script }) => title !== next.title && script !== next.script));

  const publishedTitle = 'Khamoshi Ko Log Kaise Samajhte Hain? #Shorts';
  const freshMemory = {
    lastFallbackScriptIndex: -1,
    recentFallbackScripts: [],
    async save() {},
  };
  const notRecentlyPublished = await generateFallbackShort(
    freshMemory,
    () => 0,
    [{ title: publishedTitle }],
  );
  assert.notEqual(notRecentlyPublished.title, publishedTitle);
});

test('every configured fallback is a short, looping psychology story', async () => {
  const fallbackScripts = JSON.parse(await readFile(new URL('../config/fallbackScripts.json', import.meta.url), 'utf8'));

  assert.ok(fallbackScripts.length >= 20);
  assert.ok(fallbackScripts.every(({ script, channelNiche }) => {
    const wordCount = countSpokenWords(script);
    const sentences = script.match(/[^.!?।]+[.!?।]?/gu)?.map((sentence) => sentence.trim()) ?? [];
    return channelNiche === 'psychology_hindi' &&
      wordCount >= 58 &&
      wordCount <= 67 &&
      sentences.length >= 8 &&
      sentences.every((sentence) => {
        const sentenceWords = countSpokenWords(sentence);
        return sentenceWords >= 6 && sentenceWords <= 10;
      }) &&
      sentences.at(-1) === sentences[0];
  }));
  assert.ok(fallbackScripts.every(({ hook }) => {
    const words = hook.trim().split(/\s+/u);
    return words.length >= 3 && words.length <= 4 && Array.from(hook).length <= 24;
  }));
});
